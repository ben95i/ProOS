// =====================================================================================
// BathroomLight.ino
// Raspberry Pi Pico W (arduino-pico core) bathroom light controller:
//   - LED0: a 13-bit PWM LED (pwmLED0) with anti-logarithmic brightness and smooth non-blocking fades
//   - LED1: an on/off LED
//   - a light mode per LED: always off, motion activated (a DFRobot C4002 mmWave presence
//     sensor switches the LED on and off) or always on
//   - each LED has its own trigger distance, so LED0 can light the room from a few feet away
//     while LED1 only comes on when someone is close to the sensor, and one off delay turns
//     both off once nobody has been detected for that long
//   - day and night mode (off by default): each LED has a second trigger distance used during
//     the night, whose start and end are settings; it needs the clock, so until the clock is
//     set the day distances are used
//   - HTTP command API on port 4000, settings stored in emulated EEPROM
//   - rolling in-memory log and radar status returned over HTTP
//   - a clock (date, time, time zone) set from the Automate server at boot and every 12 hours;
//     clockIsValid() says whether it has ever been set, for features that need the time
//
// Files:
//   BathroomLight.ino  Wi-Fi, the day and night timer, setup and the superloop
//   common.h           what every file shares: constants, LED numbers, mode values
//   log.cpp / .h       the rolling log and the log reply
//   http.cpp / .h      the HTTP server, the command decoder and the reply buffers
//   commands.cpp / .h  the API commands: what each command number and value does
//   settings.cpp / .h  the settings, their limits and defaults, and the EEPROM
//   lights.cpp / .h    LED0's PWM, fades and fade preview, LED1, the activity LED
//   modes.cpp / .h     the light modes
//   radar.cpp / .h     the C4002 sensor: configuration, reports, its status sections
//   zones.cpp / .h     each LED's zone: occupancy and the off delay
//   daynight.cpp / .h  day and night mode: which trigger distance is in effect
//   status.cpp / .h    the status reply
//   timesync.cpp / .h  the clock and its sync with the Automate server
//   test/              host test: the firmware run on simulated hardware (test/README.md)
//
// neotimer.h and creds.h define what they declare, so only this file may include them: that
// is why Wi-Fi and every Neotimer are here. Settings saved in the EEPROM are wiped when
// settings.cpp is compiled again (see settings.h), not by a change to this or another file.
// =====================================================================================

// shared libraries
#include <WiFi.h>
#include <neotimer.h>

// local libraries
#include "creds.h"
#include "common.h"
#include "log.h"
#include "http.h"
#include "commands.h"
#include "settings.h"
#include "lights.h"
#include "modes.h"
#include "radar.h"
#include "zones.h"
#include "daynight.h"
#include "timesync.h"

// ---- start-up ----
const uint16_t STARTUP_SETTLE_MS = 1000; // pause after starting Wi-Fi, before the web server starts

// ---- Wi-Fi ----
const uint32_t WIFI_RECONNECT_INTERVAL_MS = 30000; // how often a dropped connection is retried
const uint32_t WIFI_STATUS_INTERVAL_MS = 1000;     // how often connection changes are checked for the log
const uint16_t WIFI_DISCONNECT_SETTLE_MS = 500;    // pause between disconnecting and reconnecting
const uint32_t WIFI_POWER_SAVE_BITS = 0xf;         // power-save mode bits cleared to disable power management
Neotimer wifiReconnectTimer = Neotimer(WIFI_RECONNECT_INTERVAL_MS);
Neotimer wifiStatusTimer = Neotimer(WIFI_STATUS_INTERVAL_MS);
bool wifiConnected = false; // last connection state written to the log

// ---- day and night period ----
const uint32_t DAY_NIGHT_CHECK_INTERVAL_MS = 1000; // how often the time is checked against the night's start and end
Neotimer dayNightTimer = Neotimer(DAY_NIGHT_CHECK_INTERVAL_MS);

// ==== Wi-Fi ====

// Sets Wi-Fi client mode with the hostname from creds.h and connects to the configured network.
void connectWiFi() {
  logMessage("connecting to Wi-Fi %s", ssid);
  WiFi.mode(WIFI_STA);
  // the hostname must be set before WiFi.begin so the DHCP request carries it
  WiFi.setHostname(hostname);
  // disable power management by clearing the power-save mode bits
  uint32_t powerManagementMode = CYW43_DEFAULT_PM & ~WIFI_POWER_SAVE_BITS;
  cyw43_wifi_pm(&cyw43_state, powerManagementMode);
  WiFi.begin(ssid, ssid_pwd);
}

// Logs when the Wi-Fi connection is made or lost, checked once a second.
void logWiFiStateChanges() {
  bool checkIsDue = wifiStatusTimer.repeat();
  if (!checkIsDue) {
    return;
  }
  bool connectedNow = (WiFi.status() == WL_CONNECTED);
  bool stateChanged = (connectedNow != wifiConnected);
  if (!stateChanged) {
    return;
  }
  wifiConnected = connectedNow;
  if (connectedNow) {
    IPAddress localAddress = WiFi.localIP();
    String addressText = localAddress.toString(); // kept alive while its text is logged
    long signalStrength = (long)WiFi.RSSI();
    logMessage("Wi-Fi connected, IP %s, RSSI %ld dBm", addressText.c_str(), signalStrength);
  } else {
    logMessage("Wi-Fi connection lost");
  }
}

// Reconnects a dropped Wi-Fi connection, checked every WIFI_RECONNECT_INTERVAL_MS.
void reconnectWiFiWhenDropped() {
  bool checkIsDue = wifiReconnectTimer.repeat();
  if (!checkIsDue) {
    return;
  }
  bool connectedNow = (WiFi.status() == WL_CONNECTED);
  if (connectedNow) {
    return;
  }
  WiFi.disconnect();
  delay(WIFI_DISCONNECT_SETTLE_MS);
  connectWiFi();
}

// ==== day and night period ====

// Checks the time against the night's start and end every DAY_NIGHT_CHECK_INTERVAL_MS; called
// from the superloop. It also picks up the clock being set for the first time.
void updateDayNightPeriod() {
  bool checkIsDue = dayNightTimer.repeat();
  if (!checkIsDue) {
    return;
  }
  applyDayNightPeriod();
}

// ==== main entry points ====

// Steadies the 3.3V regulator, sets up the LED outputs, restores settings, configures the
// sensor and starts networking.
void setup() {
  forceRegulatorPwmMode();
  // initialise 13-bit PWM
  pinMode(PWM_LED0_POWER_PIN, OUTPUT);
  analogWriteFreq(PWM_FREQUENCY_HZ);
  analogWriteRange(PWM_DUTY_MAX);
  digitalWrite(PWM_LED0_POWER_PIN, LOW);
  // LED1 is a plain on/off output; GP18 shares a PWM slice with GP19 but stays a GPIO
  pinMode(LED1_POWER_PIN, OUTPUT);
  setLED1(false);
  // the on-board LED stays lit while starting up
  pinMode(LED_BUILTIN, OUTPUT);
  digitalWrite(LED_BUILTIN, HIGH);
  logMessage("BathroomLight started");
  loadSettings();
  applyAllLightModes(); // always on mode turns an LED on, the others start dark
  initRadar();
  connectWiFi();
  beginTimeSync(automate_server, logMessage);
  delay(STARTUP_SETTLE_MS);
  startHttpServer(runCommand);
  digitalWrite(LED_BUILTIN, LOW);
}

// Superloop: every task is non-blocking apart from short sensor exchanges.
void loop() {
  logWiFiStateChanges();
  reconnectWiFiWhenDropped();
  retryRadarWhenDue();
  readRadar();
  updateOccupancy();
  updatePwmLED0Fade();
  updateFadePreview();
  updateActivityLed();
  serviceHttpClient();
  // a sync that is due waits for Wi-Fi and for LED0 to finish a fade, as connecting to the
  // server can hold the loop up
  bool led0Busy = pwmLED0FadeRunning() || (fadePreviewPhase != FADE_PREVIEW_IDLE);
  bool mayConnectToTimeServer = wifiConnected && !led0Busy;
  updateTimeSync(mayConnectToTimeServer);
  updateDayNightPeriod();
  saveSettingsWhenDue();
}
