// =====================================================================================
// BathroomLight.ino
// Raspberry Pi Pico W (arduino-pico core) bathroom light controller:
//   - LED0: a 13-bit PWM LED (pwmLED0) with anti-logarithmic brightness and smooth non-blocking fades
//   - LED1: an on/off LED
//   - a light mode per LED: always off, motion activated (a DFRobot C4002 mmWave presence
//     sensor switches the LED on and off) or always on
//   - each LED has its own trigger distance and off delay, so LED0 can light the room from a
//     few feet away while LED1 only comes on when someone is close to the sensor
//   - HTTP command API on port 4000, settings stored in emulated EEPROM
//   - rolling in-memory log and radar status returned over HTTP
//   - a clock (date, time, time zone) set from the Automate server at boot and every 12 hours
//     (TimeSync.h / TimeSync.cpp); clockIsValid() says whether it has ever been set, for
//     features that need the time
//
// Layout: every type and global is declared first, then every function is defined
// before the functions that call it, so the sketch needs no function prototypes.
// Keeping all types above the first function also keeps the Arduino IDE's own
// automatic prototypes valid.
// =====================================================================================

// shared libraries
#include <WiFi.h>
#include <neotimer.h>
#include <DFRobot_C4002.h>
#include <EEPROM.h>
#include <stdarg.h>

// local libraries
#include "creds.h"
#include "TimeSync.h"

// ---- GPIO pins ----
const uint8_t LED1_POWER_PIN = 18;     // GP18 = physical pin 24
const uint8_t PWM_LED0_POWER_PIN = 19; // GP19 = physical pin 25
const uint8_t RADAR_TX_PIN = 0;        // GP0 (UART0 TX) = physical pin 1, wire to C4002 RX
const uint8_t RADAR_RX_PIN = 1;        // GP1 (UART0 RX) = physical pin 2, wire to C4002 TX
const uint8_t CYW43_GPIO_PIN_OFFSET = 64; // arduino-pico numbers the Wi-Fi chip's GPIOs from 64
const uint8_t REGULATOR_MODE_PIN = CYW43_GPIO_PIN_OFFSET + CYW43_WL_GPIO_SMPS_PIN; // RT6150 PS pin, HIGH = PWM mode

// ---- common resources ----
const char NULL_TERMINATOR = '\0';
const char NEW_LINE = '\n';
const char CARRIAGE_RETURN = '\r';
const uint32_t MS_PER_SECOND = 1000;
const uint32_t MS_PER_TENTH_SECOND = 100;
const uint32_t TENTHS_PER_SECOND = 10;
const uint32_t SECONDS_PER_MINUTE = 60;
const uint32_t SECONDS_PER_HOUR = 3600;
const uint32_t SECONDS_PER_DAY = 86400;
const uint32_t MINUTES_PER_HOUR = 60;
const uint32_t HOURS_PER_DAY = 24;
const uint16_t STARTUP_SETTLE_MS = 1000; // pause after starting Wi-Fi, before the web server starts

// ---- Wi-Fi and web server ----
const uint16_t HTTP_SERVER_PORT = 4000;
const uint32_t WIFI_RECONNECT_INTERVAL_MS = 30000; // how often a dropped connection is retried
const uint32_t WIFI_STATUS_INTERVAL_MS = 1000;     // how often connection changes are checked for the log
const uint16_t WIFI_DISCONNECT_SETTLE_MS = 500;    // pause between disconnecting and reconnecting
const uint32_t WIFI_POWER_SAVE_BITS = 0xf;         // power-save mode bits cleared to disable power management
WiFiServer httpServer(HTTP_SERVER_PORT);
Neotimer wifiReconnectTimer = Neotimer(WIFI_RECONNECT_INTERVAL_MS);
Neotimer wifiStatusTimer = Neotimer(WIFI_STATUS_INTERVAL_MS);
bool wifiConnected = false; // last connection state written to the log

// ---- rolling log (the oldest entries are overwritten, each is stamped with the uptime) ----
const uint8_t LOG_CAPACITY = 60;     // entries kept
const uint8_t LOG_TEXT_LENGTH = 80;  // max characters per entry, including the terminator
const uint8_t TIMESTAMP_TEXT_SIZE = 24; // "+<days>d HH:MM:SS" plus terminator
struct LogEntry {
  uint32_t uptimeMs;             // millis() when logged
  char text[LOG_TEXT_LENGTH];
};
LogEntry logBuffer[LOG_CAPACITY];
uint8_t logNextIndex = 0;  // entry that the next message overwrites
uint8_t logEntryCount = 0; // entries stored so far, up to LOG_CAPACITY

// ---- command decoder: requests carry "?<command>,<unused>,<value>~" in the URL ----
const uint8_t COMMAND_MESSAGE_LENGTH = 32;
const uint8_t COMMAND_FIELD_MAX_DIGITS = 4; // 4 digits so ranges up to 1100 cm fit
const char COMMAND_FRAME_START = '?';
const char COMMAND_FRAME_END = '~';
const char COMMAND_FIELD_DELIMITER = ',';
const uint8_t COMMAND_FIRST_FIELD_START = 0;
const uint8_t COMMAND_VALUE_DELIMITER_OCCURRENCE = 2; // the value follows the second delimiter
const uint8_t COMMAND_DELIMITER_NOT_FOUND = 0;        // the second delimiter can never be at position 0
char commandMessageIn[COMMAND_MESSAGE_LENGTH + 1];
char commandReplyOut[COMMAND_MESSAGE_LENGTH + 1];
uint16_t commandFramePosition = 0;
bool commandFrameReading = false;

// ---- LEDs: settings and per-LED state are arrays indexed by these numbers ----
const uint8_t LED0 = 0;      // PWM LED with brightness and fades
const uint8_t LED1 = 1;      // on/off LED
const uint8_t LED_COUNT = 2;
const char *const LED_NAMES[] = { "LED0", "LED1" };
static_assert(sizeof(LED_NAMES) / sizeof(LED_NAMES[0]) == LED_COUNT, "one name per LED");

// command numbers (first field)
const uint16_t COMMAND_LIGHT = 2;               // LED0, value: light action below
const uint16_t COMMAND_SET_LEVEL = 3;           // LED0, value: level 0-255
const uint16_t COMMAND_SET_LED0_RANGE = 5;      // LED0, value: trigger distance in cm
const uint16_t COMMAND_SET_LED0_OFF_DELAY = 7;  // LED0, value: seconds
const uint16_t COMMAND_READ_SETTINGS = 8;       // value: 0 = all, or a setting command number
const uint16_t COMMAND_READ_LOG = 9;            // value: 0 = all entries, N = newest N
const uint16_t COMMAND_RADAR_STATUS = 10;       // value: 0 = live status, 1 = also read the sensor back
const uint16_t COMMAND_RESET_SETTINGS = 12;     // value: 1 to confirm
const uint16_t COMMAND_SET_LED0_MODE = 13;      // LED0, value: light mode below
const uint16_t COMMAND_LED1 = 14;               // LED1, value: LED1 action below
const uint16_t COMMAND_SET_LED1_RANGE = 15;     // LED1, value: trigger distance in cm
const uint16_t COMMAND_SET_LED1_OFF_DELAY = 16; // LED1, value: seconds
const uint16_t COMMAND_SET_LED1_MODE = 17;      // LED1, value: light mode below
const uint16_t COMMAND_ALL_LEDS = 18;           // both LEDs, value: all-LEDs action below
const uint16_t COMMAND_SET_LED0_FADE_TIME = 19; // LED0, value: fade time 1-5, shown with a fade preview
const uint16_t COMMAND_TIME = 20;               // clock, value: time action below

// LED0 light actions (value of COMMAND_LIGHT)
const uint16_t LIGHT_ACTION_FADE_OFF = 0;
const uint16_t LIGHT_ACTION_FADE_ON = 1;
const uint16_t LIGHT_ACTION_READ_LEVEL = 2;
const uint16_t LIGHT_ACTION_READ_TARGET_STATE = 3;
const uint16_t LIGHT_ACTION_READ_ON_STATE = 4;
const int16_t LIGHT_STATE_OFF = 0; // reply of the read on state actions
const int16_t LIGHT_STATE_ON = 1;

// LED1 actions (value of COMMAND_LED1)
const uint16_t LED1_ACTION_OFF = 0;
const uint16_t LED1_ACTION_ON = 1;
const uint16_t LED1_ACTION_READ_ON_STATE = 2;

// all-LEDs actions (value of COMMAND_ALL_LEDS), each replies "<LED0 state>~<LED1 state>"
const uint16_t ALL_LEDS_ACTION_OFF = 0;
const uint16_t ALL_LEDS_ACTION_ON = 1;
const uint16_t ALL_LEDS_ACTION_READ_ON_STATES = 2;

// time actions (value of COMMAND_TIME)
const uint16_t TIME_ACTION_READ = 0;     // replies "<set>~<epoch>~<UTC offset>", "0~0~0" while not set
const uint16_t TIME_ACTION_SYNC_NOW = 1; // asks the server for the time now: replies 1 started, 0 not

// light modes (value of COMMAND_SET_LED0_MODE / COMMAND_SET_LED1_MODE), stored per LED
const uint16_t LIGHT_MODE_ALWAYS_OFF = 0; // the LED stays off, commands can't turn it on
const uint16_t LIGHT_MODE_MOTION = 1;     // detections within the LED's distance turn it on and off
const uint16_t LIGHT_MODE_ALWAYS_ON = 2;  // the LED stays on, commands can't turn it off
const char *const LIGHT_MODE_NAMES[] = { "always off", "motion activated", "always on" };
const uint8_t LIGHT_MODE_NAME_COUNT = sizeof(LIGHT_MODE_NAMES) / sizeof(LIGHT_MODE_NAMES[0]);
static_assert(LIGHT_MODE_NAME_COUNT == LIGHT_MODE_ALWAYS_ON + 1, "one name per light mode");

// other command values
const uint16_t READ_ALL_SETTINGS = 0;
const uint16_t RADAR_STATUS_WITH_READ_BACK = 1;
const uint16_t RESET_SETTINGS_CONFIRM = 1;

// ---- HTTP buffers ----
const uint8_t HTTP_REQUEST_BUFFER_SIZE = 255;
const uint16_t HTTP_CLIENT_TIMEOUT_MS = 1000; // client inactivity timeout
const uint16_t HTTP_BODY_BUFFER_SIZE = 6144;  // multi-line replies (log, status)
const uint8_t HTTP_LINE_ENDING_LENGTH = 1;    // the newline sent after every reply body
char httpRequestBuffer[HTTP_REQUEST_BUFFER_SIZE];
char httpBodyBuffer[HTTP_BODY_BUFFER_SIZE];
uint16_t httpBodyLength = 0;
bool httpReplyUsesBody = false; // true when the reply is in httpBodyBuffer instead of commandReplyOut
const uint8_t STATUS_LABEL_SIZE = 22; // a status line's label, padded to 21 characters, plus terminator


// ---- C4002 mmWave presence sensor ----
const uint32_t RADAR_BAUD_RATE = 115200;        // C4002 factory default
const uint8_t RADAR_REPORT_PERIOD = 1;          // sensor report interval in tenths of a second (100 ms), so a quick
                                                // movement close to the sensor shows up in a report
const eResolutionMode_t RADAR_RESOLUTION = eResolution20Cm; // 20 cm gates out to 4.9 m: the sensor's default 80 cm
                                                // gates can't place anything closer than about 80 cm
const uint8_t RADAR_REPORTS_PAUSED_PERIOD = 255; // report period value that stops the report stream
const uint16_t RADAR_DISAPPEAR_DELAY_S = 5;     // sensor's own hold time after a target leaves its range
const uint16_t RADAR_RANGE_CLOSEST_CM = 0;      // nearest detection distance sent to the sensor, always 0
const float RADAR_LIGHT_GATING_OFF = 0;         // light threshold 0 = detection never depends on the (covered) light sensor
const eThreshGroup_t RADAR_MOTION_SENSITIVITY = eHighThreshGroup;   // eLowThreshGroup / eMidThreshGroup / eHighThreshGroup
const eThreshGroup_t RADAR_PRESENCE_SENSITIVITY = eMidThreshGroup;  // static presence (breathing, sitting still)
const uint8_t RADAR_CONFIG_ATTEMPTS = 3;        // attempts per configuration command
const uint16_t RADAR_CONFIG_SETTLE_MS = 50;     // pause after an accepted command
const uint16_t RADAR_CONFIG_RETRY_MS = 100;     // pause before retrying a rejected command
const uint32_t RADAR_RETRY_INTERVAL_MS = 2000; // until the sensor answers (e.g. still starting up), try again this often
const uint16_t RADAR_UART_FIFO_SIZE = 256;      // receive buffer, survives short superloop stalls
const uint8_t RADAR_GATE_COUNT_MAX = 25;        // 25 gates at 20 cm resolution, 15 at 80 cm

// report frame: FA F5 AA A5 | length(2, LE, whole frame) | 00 | type | command | response | dataLength(2) | data... | checksum(2, LE)
const uint8_t RADAR_FRAME_MAX = 64;              // largest frame accepted
const uint8_t RADAR_READ_BYTES_PER_LOOP = 128;   // max bytes parsed per superloop pass
const uint8_t RADAR_FRAME_HEADER_LENGTH = 4;
const uint8_t RADAR_FRAME_HEADER[RADAR_FRAME_HEADER_LENGTH] = { FRAME_HEADER1, FRAME_HEADER2, FRAME_HEADER3, FRAME_HEADER4 };
const uint8_t RADAR_FRAME_LENGTH_INDEX = 4;      // 2 bytes, little endian
const uint8_t RADAR_FRAME_LENGTH_FIELD_END = 6;  // bytes received once the length field is complete
const uint8_t RADAR_FRAME_TYPE_INDEX = 7;
const uint8_t RADAR_FRAME_COMMAND_INDEX = 8;
const uint8_t RADAR_FRAME_DATA_LENGTH_INDEX = 10; // 2 bytes, little endian, counts the 4-byte data header too
const uint8_t RADAR_FRAME_DATA_INDEX = 12;        // first data byte, the target state in reports
const uint8_t RADAR_FRAME_CHECKSUM_LENGTH = 2;
const uint8_t RADAR_FRAME_MIN_LENGTH = 14;
const uint8_t RADAR_REPORT_MIN_LENGTH = 15;
const uint8_t RADAR_DATA_HEADER_LENGTH = 4;
const uint8_t RADAR_REPORT_DATA_MAX = 24;         // report data bytes kept for the status reply

// report data layouts from the DFRobot library: 18 bytes when packed, 20 when 32-bit aligned
const uint8_t RADAR_REPORT_PACKED_LENGTH = 18;
const uint8_t RADAR_REPORT_ALIGNED_LENGTH = 20;
struct RadarReportLayout {
  uint8_t presenceDistanceIndex; // 2 bytes, cm
  uint8_t presenceEnergyIndex;   // 0 = no presence target
  uint8_t motionDistanceIndex;   // 2 bytes, cm
  uint8_t motionSpeedIndex;      // 2 bytes, signed, cm/s
  uint8_t motionEnergyIndex;     // 0 = no motion target
};
const RadarReportLayout RADAR_REPORT_PACKED_LAYOUT = { 9, 11, 12, 14, 16 };
const RadarReportLayout RADAR_REPORT_ALIGNED_LAYOUT = { 10, 12, 14, 16, 18 };

// One target from a detection report. The sensor tracks a motion target and a presence
// target side by side, and reports the motion target even while its overall state reads
// static presence (someone standing still while a hand moves).
struct RadarTarget {
  bool seen;            // the report holds this target (its energy is above 0)
  uint16_t distanceCm;  // valid while seen, 0 included: right at the sensor
  uint8_t energy;
};

// configuration commands sent to the sensor
enum RadarSetting {
  RADAR_SETTING_RESOLUTION,
  RADAR_SETTING_REPORTS_PAUSED,
  RADAR_SETTING_REPORTS_RESUMED,
  RADAR_SETTING_LIGHT_GATING_OFF,
  RADAR_SETTING_MOTION_SENSITIVITY,
  RADAR_SETTING_PRESENCE_SENSITIVITY,
  RADAR_SETTING_MOTION_GATES,
  RADAR_SETTING_PRESENCE_GATES,
  RADAR_SETTING_DETECT_RANGE,
  RADAR_SETTING_DISAPPEAR_DELAY,
  RADAR_SETTING_COUNT
};
// the name each configuration command is logged under, in RadarSetting order
const char *const RADAR_SETTING_NAMES[] = {
  "resolution", "report pause", "report period", "light gating off", "motion sensitivity", "presence sensitivity",
  "motion gates", "presence gates", "detect range", "disappear delay"
};
static_assert(sizeof(RADAR_SETTING_NAMES) / sizeof(RADAR_SETTING_NAMES[0]) == RADAR_SETTING_COUNT, "one name per RadarSetting");
// sent in this order at boot, reports are resumed last so they can't interfere with the replies
// the resolution goes first: it sets how many gates the gate commands cover
const RadarSetting RADAR_BOOT_SEQUENCE[] = {
  RADAR_SETTING_RESOLUTION,
  RADAR_SETTING_LIGHT_GATING_OFF,
  RADAR_SETTING_MOTION_SENSITIVITY,
  RADAR_SETTING_PRESENCE_SENSITIVITY,
  RADAR_SETTING_MOTION_GATES,
  RADAR_SETTING_PRESENCE_GATES,
  RADAR_SETTING_DETECT_RANGE,
  RADAR_SETTING_DISAPPEAR_DELAY,
  RADAR_SETTING_REPORTS_RESUMED
};
const uint8_t RADAR_BOOT_SEQUENCE_LENGTH = sizeof(RADAR_BOOT_SEQUENCE) / sizeof(RADAR_BOOT_SEQUENCE[0]);

// readable names for the status reply, indexed by the library's enum values
const char *const TARGET_NAMES[] = { "none", "static presence", "motion" };
const uint8_t TARGET_NAME_COUNT = sizeof(TARGET_NAMES) / sizeof(TARGET_NAMES[0]);
static_assert(eNoTarget == 0 && ePresence == 1 && eMotion == 2, "TARGET_NAMES follows eTargetState_t");
const char *const SENSITIVITY_NAMES[] = { "low", "medium", "high", "custom (calibrated)" };
const uint8_t SENSITIVITY_NAME_COUNT = sizeof(SENSITIVITY_NAMES) / sizeof(SENSITIVITY_NAMES[0]);
static_assert(eLowThreshGroup == 0 && eMidThreshGroup == 1 && eHighThreshGroup == 2 && eCustomThreshGroup == 3,
              "SENSITIVITY_NAMES follows eThreshGroup_t");

// the library keeps getLedStatus() protected, this exposes it for the status reply
class C4002Sensor : public DFRobot_C4002 {
public:
  using DFRobot_C4002::DFRobot_C4002;
  using DFRobot_C4002::getLedStatus;
};
C4002Sensor radarSensor(&Serial1, RADAR_BAUD_RATE);

// radar state
uint8_t radarFrameBuffer[RADAR_FRAME_MAX];
uint8_t radarFrameReceived = 0;          // bytes of the current frame received so far
uint16_t radarFrameExpectedLength = 0;   // whole-frame length from the frame's length field
uint8_t radarTargetState = eNoTarget;    // last reported state: 0=none, 1=static presence, 2=motion
// an LED's zone is occupied from motion within its trigger distance until nothing has been
// detected within its hold distance (calculateZoneHoldRangeCm) for its off delay
bool zoneOccupied[LED_COUNT] = { false, false };
uint32_t zoneLastDetectionMs[LED_COUNT] = { 0, 0 };
bool radarConfigured = false;            // true once the sensor has answered and been configured
uint32_t radarLastAttemptMs = 0;         // when the sensor was last tried while it wasn't answering
uint32_t radarFramesValid = 0;
uint32_t radarFramesBadChecksum = 0;
uint32_t radarLastReportMs = 0;
bool radarHasReport = false;
uint8_t radarLastReportData[RADAR_REPORT_DATA_MAX]; // data bytes of the latest detection report
uint8_t radarLastReportDataLength = 0;

// ---- persistent settings (each firmware build starts from the defaults, see loadSettings) ----
// per LED, indexed by LED number: LED0 lights the room from about 5 ft, LED1 from about 12 in
const uint16_t TRIGGER_RANGE_DEFAULT_CM[LED_COUNT] = { 150, 30 };
const uint16_t OFF_DELAY_DEFAULT_S[LED_COUNT] = { 30, 15 };  // LED turns off after no detection in its zone for this long
const uint8_t LIGHT_MODE_DEFAULT[LED_COUNT] = { LIGHT_MODE_MOTION, LIGHT_MODE_MOTION };
const uint16_t TRIGGER_RANGE_MIN_CM = 1;          // shortest trigger distance accepted
const uint16_t RADAR_RANGE_LIMIT_CM = 490;        // farthest the sensor sees with 20 cm gates, the longest trigger distance
const uint16_t OFF_DELAY_MIN_S = 1;               // shortest off delay accepted
const uint16_t OFF_DELAY_MAX_S = 9999;            // longest off delay accepted
const uint8_t LED0_ON_LEVEL_DEFAULT = 255;         // LED0 comes on at full brightness
const uint8_t LED0_ON_LEVEL_MIN = 1;               // an on level of 0 would never light LED0
const uint8_t LED0_FADE_TIME_MIN = 1;              // the shortest fade time setting
const uint8_t LED0_FADE_TIME_MAX = 5;              // the longest fade time setting
const uint8_t LED0_FADE_TIME_DEFAULT = 3;          // about 3 s from off to full
const uint32_t SETTINGS_SAVE_INTERVAL_MS = 420000; // minimum time between EEPROM writes, 7 minutes
const uint16_t SETTINGS_EEPROM_SIZE = 256;         // emulated EEPROM size in bytes
const uint16_t SETTINGS_EEPROM_ADDRESS = 0;
const uint8_t EEPROM_ERASED_BYTE = 0xFF;           // value every byte is wiped to
const uint16_t SETTINGS_MAGIC = 0xB1A7;            // marks a stored settings block
// compile date and time: every newly compiled upload has a different stamp, so its firmware ID
// differs from the one stored with settings saved by any earlier build
const char FIRMWARE_BUILD_STAMP[] = __DATE__ " " __TIME__;
const uint32_t FNV_OFFSET_BASIS = 2166136261u;     // 32-bit FNV-1a hash constants
const uint32_t FNV_PRIME = 16777619u;
struct Settings {
  uint32_t firmwareId;                 // ID of the firmware build that saved this block
  uint16_t magic;
  uint8_t led0FadeTime;                // 1-5, how long LED0's fades take, shortest to longest (LED0_FADE_STEP_MS)
  uint8_t lightMode[LED_COUNT];        // LIGHT_MODE_ALWAYS_OFF / LIGHT_MODE_MOTION / LIGHT_MODE_ALWAYS_ON
  uint8_t led0OnLevel;                 // 1-255, the level motion and always on fade LED0 in to
  uint16_t triggerRangeCm[LED_COUNT];  // detections up to this distance turn the LED on
  uint16_t offDelaySeconds[LED_COUNT]; // time without a detection in the LED's zone before it turns off
  uint16_t checksum;
};
// the checksum, the stored-copy comparison and the EEPROM image all treat Settings as raw
// bytes, so it must not contain padding bytes (their contents are undefined)
static_assert(sizeof(Settings) == 20, "Settings must not contain padding bytes");
Settings settings;       // live settings
Settings savedSettings;  // copy of what is stored in EEPROM
bool settingsSavePending = false; // true while a change is waiting to be written
uint32_t settingsLastSaveMs = 0;  // time of the last EEPROM write (boot counts as one)

// ---- LED lights ----
bool led1On = false;                            // LED1 switches on and off at once, it has no fade
const uint8_t PWM_MAX_LEVEL = 255;             // API brightness range: 0 = off, 255 = 100%
const uint16_t PWM_DUTY_MAX = 8191;              // 13-bit duty cycle: 0 = off, 8191 = always on
// The PWM counter runs from the system clock through a whole-number divider, so every period is
// exactly the same length (a fractional divider is dithered, which shimmers at low brightness).
// At 125MHz with 8191 counts: 1 = 15.3kHz, 2 = 7.6kHz. Each duty count lasts the divider x 8ns.
// Divider 1 keeps the 15.3kHz that 4095 counts at divider 2 gave, with twice the duty steps, so
// a slow fade's dim end moves in steps half the size (2.5% of the light at the dimmest, not 5%).
const uint32_t PWM_CLOCK_DIVIDER = 1;
static_assert(PWM_CLOCK_DIVIDER >= 1 && PWM_CLOCK_DIVIDER <= 255, "the PWM clock divider must be 1-255");
const uint32_t PWM_CLOCKS_PER_PERIOD = PWM_DUTY_MAX * PWM_CLOCK_DIVIDER; // system clocks in one PWM period
const uint32_t PWM_FREQUENCY_HZ = F_CPU / PWM_CLOCKS_PER_PERIOD;
// The TC4420 and the MOSFET switching the LEDs to 12V cannot end a pulse this short: on the
// LivingRoomLamp's identical driver, held at 128ns and 160ns pulses the LEDs stayed fully on,
// at 224ns they dimmed as they should. Every level's pulse is moved up to at least this, with
// a margin.
const uint64_t LED0_MIN_PULSE_NS = 320;
const uint64_t NS_PER_SECOND = 1000000000;
const uint64_t PWM_COUNT_NS = (PWM_CLOCK_DIVIDER * NS_PER_SECOND) / F_CPU; // one duty count, 8ns at divider 1
const uint32_t LED0_MIN_DUTY = (uint32_t)((LED0_MIN_PULSE_NS - 1) / PWM_COUNT_NS + 1); // rounded up: 40 at divider 1
static_assert(PWM_COUNT_NS > 0, "the PWM duty count must last at least 1ns");
// Milliseconds per level of every LED0 fade, one per fade time setting (1-5): about 1, 2, 3, 5
// and 15 s from off to full. A fade between two other levels takes its share of that.
const uint8_t LED0_FADE_STEP_MS[] = { 4, 8, 12, 20, 59 };
const uint8_t LED0_FADE_TIME_COUNT = sizeof(LED0_FADE_STEP_MS) / sizeof(LED0_FADE_STEP_MS[0]);
static_assert(LED0_FADE_TIME_COUNT == LED0_FADE_TIME_MAX - LED0_FADE_TIME_MIN + 1, "one step time per fade time");
const uint16_t ACTIVITY_LED_BLINK_MS = 100;      // on-board LED lights this long for each command
bool activityLedOn = false;                      // true while the on-board LED shows a command
uint32_t activityLedOnMs = 0;                    // when the on-board LED was last lit
// A fade moves LED0 through positions between the whole levels, 256 to a level, so its light
// changes by a duty count at a time rather than a whole level at a time.
const int32_t LED0_POSITION_SCALE = 256;
int32_t pwmLED0Position = 0;                     // where LED0 is, in 1/256 levels: 0 = off, 65280 = level 255
int16_t pwmLED0Level = 0;                        // the nearest whole level, at least 1 while lit: 0 = off, 255 = 100%
uint16_t pwmLED0Duty = 0;                        // the duty cycle last written to the output
int16_t pwmLED0TargetLevel = 0;                  // level the LED is at or heading to, a fade runs until it is there
int32_t pwmLED0FadeStartPosition = 0;            // where the running fade began
uint32_t pwmLED0FadeStartMs = 0;                 // when the running fade began
uint32_t pwmLED0FadeDurationMs = 0;              // how long the running fade takes from start to target
// A fade preview shows a new fade time: LED0 fades to the opposite of where it is (off when it
// is on, the on level when it is off), holds there, then fades back. Any other change to LED0
// ends it at once and takes over from wherever the preview had got to.
enum FadePreviewPhase {
  FADE_PREVIEW_IDLE,     // no preview running
  FADE_PREVIEW_OUT,      // fading to the opposite level
  FADE_PREVIEW_HOLD,     // holding there for FADE_PREVIEW_HOLD_MS
  FADE_PREVIEW_BACK      // fading back to fadePreviewReturnLevel
};
const uint16_t FADE_PREVIEW_HOLD_MS = 600;       // pause between the preview's two fades
FadePreviewPhase fadePreviewPhase = FADE_PREVIEW_IDLE;
int16_t fadePreviewReturnLevel = 0;              // the level LED0 was at or heading to when the preview began
uint32_t fadePreviewHoldStartMs = 0;             // when the preview reached the opposite level
// CIE 1931 lightness curve: converts a 0-255 brightness level to a 12-bit value (0-4095) so
// equal level steps look like equal brightness steps. Every level has its own value, so fades
// have no flat spots; pwmLED0DutyForPosition() reads between levels and scales the value into
// the PWM's LED0_MIN_DUTY-8191.
const uint32_t ANTI_LOGARITHMIC_TABLE_MAX = 4095; // the table's full on
const uint16_t ANTI_LOGARITHMIC_TABLE[256] = {
      0,    2,    4,    5,    7,    9,   11,   12,   14,   16,   18,   20,   21,   23,   25,   27,
     28,   30,   32,   34,   36,   37,   39,   41,   43,   45,   47,   49,   52,   54,   56,   59,
     61,   64,   66,   69,   72,   75,   77,   80,   83,   87,   90,   93,   96,  100,  103,  107,
    111,  115,  118,  122,  126,  131,  135,  139,  144,  148,  153,  157,  162,  167,  172,  177,
    182,  187,  193,  198,  204,  209,  215,  221,  227,  233,  239,  246,  252,  259,  265,  272,
    279,  286,  293,  300,  308,  315,  323,  330,  338,  346,  354,  362,  371,  379,  388,  396,
    405,  414,  423,  432,  442,  451,  461,  470,  480,  490,  501,  511,  521,  532,  543,  553,
    564,  576,  587,  598,  610,  622,  634,  646,  658,  670,  683,  695,  708,  721,  734,  748,
    761,  775,  788,  802,  816,  831,  845,  860,  874,  889,  904,  920,  935,  951,  966,  982,
    999, 1015, 1031, 1048, 1065, 1082, 1099, 1116, 1134, 1152, 1170, 1188, 1206, 1224, 1243, 1262,
   1281, 1300, 1320, 1339, 1359, 1379, 1399, 1420, 1440, 1461, 1482, 1503, 1525, 1546, 1568, 1590,
   1612, 1635, 1657, 1680, 1703, 1726, 1750, 1774, 1797, 1822, 1846, 1870, 1895, 1920, 1945, 1971,
   1996, 2022, 2048, 2074, 2101, 2128, 2155, 2182, 2209, 2237, 2265, 2293, 2321, 2350, 2378, 2407,
   2437, 2466, 2496, 2526, 2556, 2587, 2617, 2648, 2679, 2711, 2743, 2774, 2807, 2839, 2872, 2905,
   2938, 2971, 3005, 3039, 3073, 3107, 3142, 3177, 3212, 3248, 3283, 3319, 3356, 3392, 3429, 3466,
   3503, 3541, 3578, 3617, 3655, 3694, 3732, 3772, 3811, 3851, 3891, 3931, 3972, 4012, 4054, 4095,
};

// ==== rolling log ====

// Adds one printf-style entry to the rolling log, overwriting the oldest entry when full.
// Each entry records the uptime it was logged at.
void logMessage(const char *format, ...) {
  LogEntry &entry = logBuffer[logNextIndex];
  entry.uptimeMs = millis();
  va_list arguments;
  va_start(arguments, format);
  vsnprintf(entry.text, sizeof(entry.text), format, arguments);
  va_end(arguments);
  uint16_t followingIndex = logNextIndex + 1;
  logNextIndex = followingIndex % LOG_CAPACITY;
  if (logEntryCount < LOG_CAPACITY) {
    logEntryCount = logEntryCount + 1;
  }
}

// Formats an uptime as "+<days>d HH:MM:SS".
void formatUptime(char *output, size_t outputSize, uint32_t uptimeMs) {
  uint32_t totalSeconds = uptimeMs / MS_PER_SECOND;
  uint32_t totalMinutes = totalSeconds / SECONDS_PER_MINUTE;
  uint32_t totalHours = totalSeconds / SECONDS_PER_HOUR;
  uint32_t days = totalSeconds / SECONDS_PER_DAY;
  uint32_t hours = totalHours % HOURS_PER_DAY;
  uint32_t minutes = totalMinutes % MINUTES_PER_HOUR;
  uint32_t seconds = totalSeconds % SECONDS_PER_MINUTE;
  snprintf(output, outputSize, "+%lud %02lu:%02lu:%02lu",
           (unsigned long)days, (unsigned long)hours, (unsigned long)minutes, (unsigned long)seconds);
}

// ==== HTTP reply text ====

// Starts a multi-line reply in httpBodyBuffer, replacing the single-value reply.
void startBodyReply() {
  httpBodyLength = 0;
  httpBodyBuffer[0] = NULL_TERMINATOR;
  httpReplyUsesBody = true;
}

// Appends printf-style text, given as a va_list, to the multi-line reply; text that does
// not fit is cut off. The length is summed in 32 bits so it can never wrap around.
void appendBodyFormatted(const char *format, va_list arguments) {
  uint16_t lastUsableIndex = HTTP_BODY_BUFFER_SIZE - 1;
  if (httpBodyLength >= lastUsableIndex) {
    return;
  }
  char *writePosition = httpBodyBuffer + httpBodyLength;
  size_t spaceRemaining = HTTP_BODY_BUFFER_SIZE - httpBodyLength;
  int charactersWritten = vsnprintf(writePosition, spaceRemaining, format, arguments);
  if (charactersWritten > 0) {
    uint32_t extendedLength = (uint32_t)httpBodyLength + (uint32_t)charactersWritten;
    if (extendedLength > lastUsableIndex) {
      extendedLength = lastUsableIndex;
    }
    httpBodyLength = (uint16_t)extendedLength;
  }
}

// Appends printf-style text to the multi-line reply.
void appendBody(const char *format, ...) {
  va_list arguments;
  va_start(arguments, format);
  appendBodyFormatted(format, arguments);
  va_end(arguments);
}

// Appends a status line: the label padded to 21 characters, then the value. Indented lines
// put their two spaces at the start of the label.
void appendBodyField(const char *label, const char *format, ...) {
  appendBody("%-21s", label);
  va_list arguments;
  va_start(arguments, format);
  appendBodyFormatted(format, arguments);
  va_end(arguments);
}

// Sets a single number as the reply.
void replyWithNumber(int16_t value) {
  snprintf(commandReplyOut, sizeof(commandReplyOut), "%d", value);
}

// Reads a little-endian 16-bit value from a byte buffer.
uint16_t readLittleEndianUint16(const uint8_t *buffer, uint16_t index) {
  uint16_t lowByte = buffer[index];
  uint16_t highByte = buffer[index + 1];
  uint16_t shiftedHighByte = highByte << 8;
  uint16_t value = lowByte | shiftedHighByte;
  return value;
}

// ==== persistent settings ====

// Returns the 16-bit sum of a run of bytes, the checksum used by the settings and the sensor.
uint16_t sumBytes(const uint8_t *bytes, size_t length) {
  uint16_t byteSum = 0;
  for (size_t byteIndex = 0; byteIndex < length; byteIndex++) {
    byteSum = byteSum + bytes[byteIndex];
  }
  return byteSum;
}

// Returns the checksum of every settings byte before the checksum field.
uint16_t calculateSettingsChecksum(const Settings &candidate) {
  const uint8_t *settingsBytes = (const uint8_t *)&candidate;
  size_t checksummedLength = offsetof(Settings, checksum);
  return sumBytes(settingsBytes, checksummedLength);
}

// Returns true when a trigger distance is one the sensor can detect: 1-490 cm.
bool triggerRangeValid(uint16_t rangeCm) {
  bool atLeastMinimum = (rangeCm >= TRIGGER_RANGE_MIN_CM);
  bool withinSensorLimit = (rangeCm <= RADAR_RANGE_LIMIT_CM);
  bool valid = atLeastMinimum && withinSensorLimit;
  return valid;
}

// Returns true when an off delay is within 1-9999 s.
bool offDelayValid(uint16_t delaySeconds) {
  bool atLeastMinimum = (delaySeconds >= OFF_DELAY_MIN_S);
  bool withinLimit = (delaySeconds <= OFF_DELAY_MAX_S);
  bool valid = atLeastMinimum && withinLimit;
  return valid;
}

// Returns true when every setting value is within its allowed range.
bool settingValuesInRange(const Settings &candidate) {
  bool fadeTimeAtLeastMinimum = (candidate.led0FadeTime >= LED0_FADE_TIME_MIN);
  bool fadeTimeWithinLimit = (candidate.led0FadeTime <= LED0_FADE_TIME_MAX);
  bool valuesInRange = fadeTimeAtLeastMinimum && fadeTimeWithinLimit;
  for (uint8_t led = 0; led < LED_COUNT; led++) {
    bool rangeValid = triggerRangeValid(candidate.triggerRangeCm[led]);
    bool delayValid = offDelayValid(candidate.offDelaySeconds[led]);
    bool lightModeKnown = (candidate.lightMode[led] <= LIGHT_MODE_ALWAYS_ON);
    bool ledSettingsValid = rangeValid && delayValid && lightModeKnown;
    valuesInRange = valuesInRange && ledSettingsValid;
  }
  bool onLevelValid = (candidate.led0OnLevel >= LED0_ON_LEVEL_MIN);
  valuesInRange = valuesInRange && onLevelValid;
  return valuesInRange;
}

// Returns the ID of this firmware build: a 32-bit FNV-1a hash of its compile date and time.
uint32_t calculateFirmwareId() {
  uint32_t hash = FNV_OFFSET_BASIS;
  size_t stampLength = strlen(FIRMWARE_BUILD_STAMP);
  for (size_t characterIndex = 0; characterIndex < stampLength; characterIndex++) {
    uint8_t character = (uint8_t)FIRMWARE_BUILD_STAMP[characterIndex];
    uint32_t mixedHash = hash ^ character;
    hash = mixedHash * FNV_PRIME;
  }
  return hash;
}

// Returns true when a settings block was saved by this firmware build, is intact and every
// value is within its allowed range.
bool settingsAreValid(const Settings &candidate) {
  uint16_t expectedChecksum = calculateSettingsChecksum(candidate);
  uint32_t thisFirmwareId = calculateFirmwareId();
  bool hasMagic = (candidate.magic == SETTINGS_MAGIC);
  bool savedByThisFirmware = (candidate.firmwareId == thisFirmwareId);
  bool checksumMatches = (candidate.checksum == expectedChecksum);
  bool blockIsIntact = hasMagic && savedByThisFirmware && checksumMatches;
  bool valuesInRange = settingValuesInRange(candidate);
  bool allValid = blockIsIntact && valuesInRange;
  return allValid;
}

// Fills a settings block with the default values, including its firmware ID, marker and checksum.
void applyDefaultSettings(Settings &target) {
  target.firmwareId = calculateFirmwareId();
  target.magic = SETTINGS_MAGIC;
  target.led0FadeTime = LED0_FADE_TIME_DEFAULT;
  target.led0OnLevel = LED0_ON_LEVEL_DEFAULT;
  for (uint8_t led = 0; led < LED_COUNT; led++) {
    target.lightMode[led] = LIGHT_MODE_DEFAULT[led];
    target.triggerRangeCm[led] = TRIGGER_RANGE_DEFAULT_CM[led];
    target.offDelaySeconds[led] = OFF_DELAY_DEFAULT_S[led];
  }
  target.checksum = calculateSettingsChecksum(target);
}

// Erases every byte of the emulated EEPROM and stores the live settings in it, so nothing saved
// by another firmware build survives. Returns true when the flash write succeeded.
bool wipeSettingsStorage() {
  for (uint16_t address = 0; address < SETTINGS_EEPROM_SIZE; address++) {
    EEPROM.write(address, EEPROM_ERASED_BYTE);
  }
  EEPROM.put(SETTINGS_EEPROM_ADDRESS, settings);
  bool committed = EEPROM.commit();
  return committed;
}

// Restores the settings this firmware build saved in EEPROM. Settings are never carried over from
// another build: on the first boot after an upload (or when the block is missing or damaged) the
// EEPROM is wiped and the defaults are stored. Boot counts as a write, so the first save can
// happen 7 minutes after power-up.
void loadSettings() {
  EEPROM.begin(SETTINGS_EEPROM_SIZE);
  EEPROM.get(SETTINGS_EEPROM_ADDRESS, settings);
  bool storedSettingsValid = settingsAreValid(settings);
  if (storedSettingsValid) {
    logMessage("restored LED0 %ucm %us mode %u level %u fade %u, LED1 %ucm %us mode %u",
               settings.triggerRangeCm[LED0], settings.offDelaySeconds[LED0], settings.lightMode[LED0],
               settings.led0OnLevel, settings.led0FadeTime,
               settings.triggerRangeCm[LED1], settings.offDelaySeconds[LED1], settings.lightMode[LED1]);
  } else {
    applyDefaultSettings(settings);
    bool wiped = wipeSettingsStorage();
    if (wiped) {
      logMessage("no settings from this firmware: EEPROM wiped, using defaults");
    } else {
      logMessage("EEPROM wipe failed, using defaults");
    }
  }
  savedSettings = settings;
  settingsLastSaveMs = millis();
}

// Marks the settings as changed, so they are written on the next allowed save.
void markSettingsChanged() {
  settings.checksum = calculateSettingsChecksum(settings);
  settingsSavePending = true;
}

// Writes pending settings to EEPROM, at most once per SETTINGS_SAVE_INTERVAL_MS to limit flash
// wear. Several quick changes cost one write, and nothing is written when the settings were
// changed back to what is already stored.
void saveSettingsWhenDue() {
  if (!settingsSavePending) {
    return;
  }
  uint32_t msSinceLastSave = millis() - settingsLastSaveMs;
  bool intervalElapsed = (msSinceLastSave >= SETTINGS_SAVE_INTERVAL_MS);
  if (!intervalElapsed) {
    return;
  }
  settingsSavePending = false;
  int comparison = memcmp(&settings, &savedSettings, sizeof(Settings));
  bool matchesStoredCopy = (comparison == 0);
  if (matchesStoredCopy) {
    return;
  }
  EEPROM.put(SETTINGS_EEPROM_ADDRESS, settings);
  bool committed = EEPROM.commit();
  if (committed) {
    savedSettings = settings;
    logMessage("settings saved to EEPROM");
  } else {
    settingsSavePending = true; // retry after the next interval
    logMessage("settings save to EEPROM failed, retrying in 7 min");
  }
  settingsLastSaveMs = millis();
}

// Returns how long an LED's zone stays occupied after its last detection: the LED's off delay.
// It counts from the last detection within the zone's hold distance (calculateZoneHoldRangeCm),
// so leaving that distance but staying in the room starts it at once; leaving the sensor's
// view altogether adds the sensor's own hold (RADAR_DISAPPEAR_DELAY_S), as the sensor keeps
// reporting the target that long.
uint32_t calculateZoneHoldMs(uint8_t led) {
  uint32_t offDelaySeconds = settings.offDelaySeconds[led];
  uint32_t zoneHoldMs = offDelaySeconds * MS_PER_SECOND;
  return zoneHoldMs;
}

// Returns the distance the sensor detects out to: the farther of the two LEDs' trigger
// distances, so the sensor ignores movement beyond both zones (such as a passing doorway).
uint16_t calculateSensorRangeCm() {
  uint16_t sensorRangeCm = 0;
  for (uint8_t led = 0; led < LED_COUNT; led++) {
    uint16_t ledRangeCm = settings.triggerRangeCm[led];
    if (ledRangeCm > sensorRangeCm) {
      sensorRangeCm = ledRangeCm;
    }
  }
  return sensorRangeCm;
}

// Returns the distance within which a target keeps an occupied zone occupied: the farther of
// the two trigger distances, the same for both LEDs, so anyone there, moving or still, keeps
// every light that is on lit. Accent 91 cm, main 25 cm: 91 for both.
uint16_t calculateZoneHoldRangeCm() {
  uint16_t fartherRangeCm = calculateSensorRangeCm();
  return fartherRangeCm;
}

// ==== LED light ====

// Holds the Pico W's RT6150 3.3V regulator in fixed-frequency PWM mode. Its default
// power-saving mode skips switching cycles at light load, which leaves a low-frequency
// ripple on the 3.3V rail; PWM mode keeps the rail steady for a few mA more idle current.
void forceRegulatorPwmMode() {
  pinMode(REGULATOR_MODE_PIN, OUTPUT);
  digitalWrite(REGULATOR_MODE_PIN, HIGH);
}

// Limits a requested brightness level to 0-255.
int16_t clampPwmLevel(int16_t requestedLevel) {
  int16_t clampedLevel = requestedLevel;
  if (clampedLevel >= PWM_MAX_LEVEL) {
    clampedLevel = PWM_MAX_LEVEL;
  }
  if (clampedLevel <= 0) {
    clampedLevel = 0;
  }
  return clampedLevel;
}

// Returns the 13-bit duty cycle for a position in 1/256 levels (0-65280): 0 for off, otherwise
// the anti-logarithmic table read between the two levels the position falls between, scaled
// into LED0_MIN_DUTY-8191, so a fade passes through every duty count on its way instead of
// jumping a level at a time, no pulse is too short for the driver, and full on stays 8191.
// Position 256 (level 1) gives 44 (352ns), position 384 (level 1.5) 46, level 2 48.
uint16_t pwmLED0DutyForPosition(int32_t position) {
  bool off = (position <= 0);
  if (off) {
    return 0;
  }
  int32_t lowerLevel = position / LED0_POSITION_SCALE;
  int32_t fraction = position % LED0_POSITION_SCALE;
  int32_t upperLevel = lowerLevel + 1;
  if (upperLevel > PWM_MAX_LEVEL) {
    upperLevel = PWM_MAX_LEVEL;
  }
  uint32_t lowerTableValue = ANTI_LOGARITHMIC_TABLE[lowerLevel];
  uint32_t upperTableValue = ANTI_LOGARITHMIC_TABLE[upperLevel];
  uint32_t tableStep = upperTableValue - lowerTableValue;
  uint32_t fractionOfStep = tableStep * (uint32_t)fraction;
  uint32_t scaledLowerValue = lowerTableValue * LED0_POSITION_SCALE;
  uint64_t fineTableValue = scaledLowerValue + fractionOfStep; // table counts x 256
  uint64_t fineTableMax = (uint64_t)ANTI_LOGARITHMIC_TABLE_MAX * LED0_POSITION_SCALE;
  uint64_t dutyAboveMinimum = PWM_DUTY_MAX - LED0_MIN_DUTY;
  uint64_t scaledProduct = fineTableValue * dutyAboveMinimum;
  uint64_t roundingHalf = fineTableMax / 2;
  uint64_t scaledDuty = (scaledProduct + roundingHalf) / fineTableMax;
  uint32_t dutyCycle = LED0_MIN_DUTY + (uint32_t)scaledDuty;
  return (uint16_t)dutyCycle;
}

// Sets pwmLED0 to a position in 1/256 levels (0-65280): the duty cycle from
// pwmLED0DutyForPosition(), with fully on and off as a plain digital output. The output is
// written only when the duty cycle changes, as a slow fade stays on one for several loops.
// pwmLED0Level follows as the nearest whole level, at least 1 while LED0 is lit at all.
void setPwmLED0Position(int32_t position) {
  uint16_t dutyCycle = pwmLED0DutyForPosition(position);
  bool dutyChanged = (dutyCycle != pwmLED0Duty);
  if (dutyChanged) {
    bool fullyOn = (dutyCycle == PWM_DUTY_MAX);
    bool fullyOff = (dutyCycle == 0);
    if (fullyOn) {
      digitalWrite(PWM_LED0_POWER_PIN, HIGH);
    } else if (fullyOff) {
      digitalWrite(PWM_LED0_POWER_PIN, LOW);
    } else {
      analogWrite(PWM_LED0_POWER_PIN, dutyCycle);
    }
    pwmLED0Duty = dutyCycle;
  }
  pwmLED0Position = position;
  int32_t roundingHalf = LED0_POSITION_SCALE / 2;
  int32_t nearestLevel = (position + roundingHalf) / LED0_POSITION_SCALE;
  bool lit = (position > 0);
  if (lit && nearestLevel == 0) {
    nearestLevel = 1;
  }
  pwmLED0Level = (int16_t)nearestLevel;
}

// Sets pwmLED0 straight to a whole level, clamped to 0-255.
void setPwmLED0(int16_t requestedLevel) {
  int16_t level = clampPwmLevel(requestedLevel);
  int32_t position = (int32_t)level * LED0_POSITION_SCALE;
  setPwmLED0Position(position);
}

// Returns true while a fade is running: LED0 is not yet at its target level.
bool pwmLED0FadeRunning() {
  int32_t targetPosition = (int32_t)pwmLED0TargetLevel * LED0_POSITION_SCALE;
  bool fadeRunning = (pwmLED0Position != targetPosition);
  return fadeRunning;
}

// Returns the milliseconds per level of LED0's fades at the fade time setting: 12 at 3.
uint8_t led0FadeStepMs() {
  uint8_t stepIndex = settings.led0FadeTime - LED0_FADE_TIME_MIN;
  return LED0_FADE_STEP_MS[stepIndex];
}

// Returns how long a fade from off to full takes at a fade time setting, in tenths of a
// second: 31 (3.1 s) at 3.
uint32_t led0FullFadeTenths(uint8_t fadeTime) {
  uint8_t stepIndex = fadeTime - LED0_FADE_TIME_MIN;
  uint32_t stepMs = LED0_FADE_STEP_MS[stepIndex];
  uint32_t fullFadeMs = stepMs * PWM_MAX_LEVEL;
  uint32_t roundingHalf = MS_PER_TENTH_SECOND / 2;
  uint32_t fullFadeTenths = (fullFadeMs + roundingHalf) / MS_PER_TENTH_SECOND;
  return fullFadeTenths;
}

// Starts a non-blocking fade from where LED0 is to the target level, at the speed of the fade
// time setting: its duration is the distance in levels times the setting's milliseconds per
// level, so 255 to 0 at fade time 3 takes 3060 ms and 128 to 0 half that. A new fade replaces
// any fade already in progress, from wherever it had got to; a fade preview calls this
// directly, every other fade goes through startFadePwmLED0().
void beginPwmLED0Fade(int16_t requestedTarget) {
  pwmLED0TargetLevel = clampPwmLevel(requestedTarget);
  int32_t targetPosition = (int32_t)pwmLED0TargetLevel * LED0_POSITION_SCALE;
  int32_t positionDifference = targetPosition - pwmLED0Position;
  uint32_t distance = (uint32_t)abs(positionDifference);
  uint32_t stepMs = led0FadeStepMs();
  uint32_t distanceTimesStep = distance * stepMs;
  pwmLED0FadeDurationMs = distanceTimesStep / LED0_POSITION_SCALE;
  pwmLED0FadeStartPosition = pwmLED0Position;
  pwmLED0FadeStartMs = millis();
}

// Ends a running fade preview where it is, so the change that called this takes over LED0.
void endFadePreview() {
  fadePreviewPhase = FADE_PREVIEW_IDLE;
}

// Starts a fade of LED0 to the target level (see beginPwmLED0Fade), ending any fade preview.
void startFadePwmLED0(int16_t requestedTarget) {
  endFadePreview();
  beginPwmLED0Fade(requestedTarget);
}

// Returns the level LED0 is at or heading to, leaving out a fade preview: while one runs, the
// level it returns to. Every on state and brightness reply reads this, so a preview never
// shows as LED0 turning on or off.
int16_t led0SettledLevel() {
  bool previewRunning = (fadePreviewPhase != FADE_PREVIEW_IDLE);
  if (previewRunning) {
    return fadePreviewReturnLevel;
  }
  return pwmLED0TargetLevel;
}

// Moves a running fade on; called from the superloop. LED0's position follows the time since
// the fade began in a straight line, which the lightness curve turns into an even change in
// how bright it looks, and every pass of the loop updates it, so the light changes by a duty
// count at a time however slow the fade. Time lost while the loop was busy (serving a slow
// client) is caught up on the next pass, so the fade keeps its overall duration.
void updatePwmLED0Fade() {
  bool fadeRunning = pwmLED0FadeRunning();
  if (!fadeRunning) {
    return;
  }
  int32_t targetPosition = (int32_t)pwmLED0TargetLevel * LED0_POSITION_SCALE;
  uint32_t msSinceStart = millis() - pwmLED0FadeStartMs;
  bool fadeFinished = (msSinceStart >= pwmLED0FadeDurationMs);
  if (fadeFinished) {
    setPwmLED0Position(targetPosition);
    return;
  }
  int64_t fadeDistance = targetPosition - pwmLED0FadeStartPosition; // negative while fading down
  int64_t distanceTimesElapsed = fadeDistance * (int64_t)msSinceStart;
  int64_t distanceTravelled = distanceTimesElapsed / (int64_t)pwmLED0FadeDurationMs;
  int32_t position = pwmLED0FadeStartPosition + (int32_t)distanceTravelled;
  setPwmLED0Position(position);
}

// Starts a fade preview of the fade time setting (see FadePreviewPhase): LED0 fades off when it
// is on or fading on, else in to its on level, holds, then fades back. It runs in every light
// mode, as it always ends where it began. A preview started while one runs keeps the first
// one's return level, so a run of new fade times still ends where LED0 was.
void startFadePreview() {
  int16_t returnLevel = led0SettledLevel();
  bool led0OnOrFadingOn = (returnLevel > 0);
  int16_t oppositeLevel = settings.led0OnLevel;
  if (led0OnOrFadingOn) {
    oppositeLevel = 0;
  }
  fadePreviewReturnLevel = returnLevel;
  fadePreviewPhase = FADE_PREVIEW_OUT;
  beginPwmLED0Fade(oppositeLevel);
  logMessage("fade preview: LED0 fading to %d, then back to %d", oppositeLevel, returnLevel);
}

// Moves a fade preview on once each part ends: the fade out into the hold, the hold into the
// fade back, the fade back into no preview; called from the superloop after updatePwmLED0Fade().
void updateFadePreview() {
  bool fadeFinished = !pwmLED0FadeRunning();
  switch (fadePreviewPhase) {
    case FADE_PREVIEW_OUT:
      if (fadeFinished) {
        fadePreviewPhase = FADE_PREVIEW_HOLD;
        fadePreviewHoldStartMs = millis();
      }
      break;
    case FADE_PREVIEW_HOLD: {
      uint32_t msHeld = millis() - fadePreviewHoldStartMs;
      bool holdFinished = (msHeld >= FADE_PREVIEW_HOLD_MS);
      if (holdFinished) {
        fadePreviewPhase = FADE_PREVIEW_BACK;
        beginPwmLED0Fade(fadePreviewReturnLevel);
      }
      break;
    }
    case FADE_PREVIEW_BACK:
      if (fadeFinished) {
        fadePreviewPhase = FADE_PREVIEW_IDLE;
        logMessage("fade preview: LED0 back at %d", pwmLED0Level);
      }
      break;
    default:
      break;
  }
}

// Switches LED1 on (true) or off (false) at once.
void setLED1(bool turnOn) {
  if (turnOn) {
    digitalWrite(LED1_POWER_PIN, HIGH);
  } else {
    digitalWrite(LED1_POWER_PIN, LOW);
  }
  led1On = turnOn;
}

// Returns true while an LED is on or on its way on: LED0 while its fade target is above 0 (the
// level a fade preview returns to while one runs), LED1 while it is switched on.
bool ledIsOnOrFadingOn(uint8_t led) {
  if (led == LED0) {
    int16_t settledLevel = led0SettledLevel();
    bool led0OnOrFadingOn = (settledLevel > 0);
    return led0OnOrFadingOn;
  }
  return led1On;
}

// Returns an LED's on state for a reply: LIGHT_STATE_ON (1) while it is on or fading on,
// LIGHT_STATE_OFF (0) while it is off or fading off.
int16_t ledOnState(uint8_t led) {
  bool onOrFadingOn = ledIsOnOrFadingOn(led);
  int16_t onState = LIGHT_STATE_OFF;
  if (onOrFadingOn) {
    onState = LIGHT_STATE_ON;
  }
  return onState;
}

// Turns an LED on: LED0 fades in to pwmLevel at its fade time, LED1 switches on at once and
// ignores the level. turnLedOn(LED0, settings.led0OnLevel)
void turnLedOn(uint8_t led, int16_t pwmLevel) {
  if (led == LED0) {
    startFadePwmLED0(pwmLevel);
  } else {
    setLED1(true);
  }
}

// Turns an LED off: LED0 fades off at its fade time, LED1 switches off at once.
void turnLedOff(uint8_t led) {
  if (led == LED0) {
    startFadePwmLED0(0);
  } else {
    setLED1(false);
  }
}

// Logs an LED coming on, after turnLedOn: "<reason>: LED0 fading in to 200" or "<reason>: LED1 on".
void logLedTurningOn(uint8_t led, const char *reason) {
  const char *ledName = LED_NAMES[led];
  if (led == LED0) {
    logMessage("%s: %s fading in to %d", reason, ledName, pwmLED0TargetLevel);
  } else {
    logMessage("%s: %s on", reason, ledName);
  }
}

// Logs an LED going off: "<reason>: LED0 fading off" or "<reason>: LED1 off".
void logLedTurningOff(uint8_t led, const char *reason) {
  const char *ledName = LED_NAMES[led];
  if (led == LED0) {
    logMessage("%s: %s fading off", reason, ledName);
  } else {
    logMessage("%s: %s off", reason, ledName);
  }
}

// Lights the on-board LED to show a command ran; updateActivityLed() turns it off again, so
// nothing waits. A command arriving while it is lit restarts the blink.
void blinkActivityLed() {
  if (!activityLedOn) {
    digitalWrite(LED_BUILTIN, HIGH);
  }
  activityLedOn = true;
  activityLedOnMs = millis();
}

// Turns the on-board LED off once it has been lit for ACTIVITY_LED_BLINK_MS; called from the superloop.
void updateActivityLed() {
  if (!activityLedOn) {
    return;
  }
  uint32_t msLit = millis() - activityLedOnMs;
  bool blinkFinished = (msLit >= ACTIVITY_LED_BLINK_MS);
  if (!blinkFinished) {
    return;
  }
  digitalWrite(LED_BUILTIN, LOW);
  activityLedOn = false;
}

// ==== light modes ====

// Returns the readable name of a light mode.
const char *lightModeName(uint16_t lightMode) {
  bool knownMode = (lightMode < LIGHT_MODE_NAME_COUNT);
  if (!knownMode) {
    return "unknown";
  }
  return LIGHT_MODE_NAMES[lightMode];
}

// Returns true when an LED's light mode wants it on: always on does, always off doesn't, and
// motion activated does while the LED's zone is occupied.
bool lightModeWantsLedOn(uint8_t led) {
  uint8_t lightMode = settings.lightMode[led];
  bool alwaysOn = (lightMode == LIGHT_MODE_ALWAYS_ON);
  bool motionActivated = (lightMode == LIGHT_MODE_MOTION);
  bool motionWantsLedOn = motionActivated && zoneOccupied[led];
  bool wantsLedOn = alwaysOn || motionWantsLedOn;
  return wantsLedOn;
}

// Brings an LED to what its light mode calls for, at boot and after a mode change: LED0 fades
// in to the on level or fades off, LED1 switches. An LED already where the mode wants it is
// left alone.
void applyLightMode(uint8_t led) {
  bool wantsLedOn = lightModeWantsLedOn(led);
  bool ledOnOrFadingOn = ledIsOnOrFadingOn(led);
  bool needsTurningOn = wantsLedOn && !ledOnOrFadingOn;
  bool needsTurningOff = !wantsLedOn && ledOnOrFadingOn;
  const char *modeName = lightModeName(settings.lightMode[led]);
  if (needsTurningOn) {
    turnLedOn(led, settings.led0OnLevel);
    logLedTurningOn(led, modeName);
  } else if (needsTurningOff) {
    turnLedOff(led);
    logLedTurningOff(led, modeName);
  }
}

// Brings both LEDs to what their light modes call for.
void applyAllLightModes() {
  for (uint8_t led = 0; led < LED_COUNT; led++) {
    applyLightMode(led);
  }
}

// Returns true when a command may turn an LED on: never in always off mode, and in motion
// activated mode only while the LED's zone is occupied or the LED is already on, so an empty
// zone stays dark until motion is detected in it.
bool commandMayTurnLedOn(uint8_t led) {
  uint8_t lightMode = settings.lightMode[led];
  bool alwaysOff = (lightMode == LIGHT_MODE_ALWAYS_OFF);
  bool motionActivated = (lightMode == LIGHT_MODE_MOTION);
  bool ledOnOrFadingOn = ledIsOnOrFadingOn(led);
  bool zoneEmptyAndDark = !zoneOccupied[led] && !ledOnOrFadingOn;
  bool motionKeepsLedOff = motionActivated && zoneEmptyAndDark;
  bool mayTurnOn = !alwaysOff && !motionKeepsLedOff;
  return mayTurnOn;
}

// Returns true when a command may turn an LED off: in every mode except always on.
bool commandMayTurnLedOff(uint8_t led) {
  bool alwaysOn = (settings.lightMode[led] == LIGHT_MODE_ALWAYS_ON);
  bool mayTurnOff = !alwaysOn;
  return mayTurnOff;
}

// Returns why a command was not allowed to turn an LED on, for the log.
const char *ledStaysOffReason(uint8_t led) {
  bool alwaysOff = (settings.lightMode[led] == LIGHT_MODE_ALWAYS_OFF);
  if (alwaysOff) {
    return "always off mode";
  }
  return "motion activated, zone empty";
}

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

// ==== C4002 configuration ====

// Discards any partly received report frame. Needed after every library exchange, because
// the library reads (and flushes) the same serial port the report parser uses.
void resetRadarFrameParser() {
  radarFrameReceived = 0;
}

// Enables every distance gate of one type; the detect range then limits the distance.
bool enableAllRadarGates(eDistanceGateType_t gateType) {
  uint8_t gateStates[RADAR_GATE_COUNT_MAX];
  memset(gateStates, C4002_ENABLE, sizeof(gateStates));
  bool accepted = radarSensor.configureGate(gateType, gateStates);
  return accepted;
}

// Sends one configuration command to the sensor once; returns true when it was accepted.
bool sendRadarSetting(RadarSetting setting) {
  switch (setting) {
    case RADAR_SETTING_RESOLUTION:
      return radarSensor.setResolutionMode(RADAR_RESOLUTION);
    case RADAR_SETTING_REPORTS_PAUSED:
      return radarSensor.setReportPeriod(RADAR_REPORTS_PAUSED_PERIOD);
    case RADAR_SETTING_REPORTS_RESUMED:
      return radarSensor.setReportPeriod(RADAR_REPORT_PERIOD);
    case RADAR_SETTING_LIGHT_GATING_OFF:
      // the light sensor is covered: threshold 0 turns off light-level gating, so detection
      // never depends on it, whatever the sensor was left set to
      return radarSensor.setLightThresh(RADAR_LIGHT_GATING_OFF);
    case RADAR_SETTING_MOTION_SENSITIVITY:
      return radarSensor.setSensitivity(eMotionDistGate, RADAR_MOTION_SENSITIVITY);
    case RADAR_SETTING_PRESENCE_SENSITIVITY:
      return radarSensor.setSensitivity(ePresenceDistGate, RADAR_PRESENCE_SENSITIVITY);
    case RADAR_SETTING_MOTION_GATES:
      return enableAllRadarGates(eMotionDistGate);
    case RADAR_SETTING_PRESENCE_GATES:
      return enableAllRadarGates(ePresenceDistGate);
    case RADAR_SETTING_DETECT_RANGE: {
      // limits detection to the LEDs' zones, ignoring movement beyond the farther one
      uint16_t sensorRangeCm = calculateSensorRangeCm();
      return radarSensor.setDetectRange(RADAR_RANGE_CLOSEST_CM, sensorRangeCm);
    }
    case RADAR_SETTING_DISAPPEAR_DELAY:
      // holds detection through brief pauses; short holds make the sensor flip to unoccupied
      // and lock itself out of detecting for a further second each time
      return radarSensor.setTargetDisappearDelay(RADAR_DISAPPEAR_DELAY_S);
    default:
      return false;
  }
}

// Sends a configuration command, retrying when it is rejected; logs it by name if every
// attempt fails. Returns true when the sensor accepted it. Resets the report parser after
// the exchange.
bool configureRadarSetting(RadarSetting setting) {
  bool accepted = false;
  for (uint8_t attempt = 0; attempt < RADAR_CONFIG_ATTEMPTS; attempt++) {
    accepted = sendRadarSetting(setting);
    if (accepted) {
      delay(RADAR_CONFIG_SETTLE_MS);
      break;
    }
    delay(RADAR_CONFIG_RETRY_MS);
  }
  resetRadarFrameParser();
  if (!accepted) {
    const char *settingName = RADAR_SETTING_NAMES[setting];
    logMessage("C4002 failed to set %s", settingName);
  }
  return accepted;
}

// Sends the detect range (out to the farther trigger distance) to the running sensor. Reports
// are paused around the change: the library takes the first frame it reads as the reply, so a
// report arriving at the same moment would otherwise be mistaken for it, and a rejected change
// would look accepted.
void updateRadarRange() {
  if (!radarConfigured) {
    // the sensor isn't answering yet: it gets the stored range when it is configured
    return;
  }
  bool paused = configureRadarSetting(RADAR_SETTING_REPORTS_PAUSED);
  if (!paused) {
    return;
  }
  configureRadarSetting(RADAR_SETTING_DETECT_RANGE);
  configureRadarSetting(RADAR_SETTING_REPORTS_RESUMED);
}

// Sends every boot setting in RADAR_BOOT_SEQUENCE, carrying on past failures so as much as
// possible is configured. Returns true when every setting was accepted.
bool applyRadarBootConfiguration() {
  bool allAccepted = true;
  for (uint8_t stepIndex = 0; stepIndex < RADAR_BOOT_SEQUENCE_LENGTH; stepIndex++) {
    RadarSetting setting = RADAR_BOOT_SEQUENCE[stepIndex];
    bool accepted = configureRadarSetting(setting);
    if (!accepted) {
      allAccepted = false;
    }
  }
  return allAccepted;
}

// Tries once to reach the sensor and, when it answers, sends the boot configuration. Returns
// true when the sensor answered. An unanswered attempt blocks for about 0.1 s.
bool tryStartRadar() {
  radarLastAttemptMs = millis();
  // begin() opens Serial1 and pauses reporting while the sensor is configured
  bool sensorAnswered = radarSensor.begin();
  if (!sensorAnswered) {
    return false;
  }
  bool allAccepted = applyRadarBootConfiguration();
  radarConfigured = true;
  if (allAccepted) {
    logMessage("C4002 ready");
  } else {
    logMessage("C4002 found, configuration incomplete");
  }
  return true;
}

// Sets up UART0 for the sensor and tries it once (setup only). A sensor that is still starting
// up is retried from the superloop, so boot isn't held up and the light stays controllable
// over HTTP in the meantime.
void initRadar() {
  // a larger receive buffer lets reports survive short superloop stalls
  // (Wi-Fi reconnect, slow HTTP client)
  Serial1.setTX(RADAR_TX_PIN);
  Serial1.setRX(RADAR_RX_PIN);
  Serial1.setFIFOSize(RADAR_UART_FIFO_SIZE);
  bool sensorAnswered = tryStartRadar();
  if (!sensorAnswered) {
    logMessage("C4002 not responding yet, retrying every %lus",
               (unsigned long)(RADAR_RETRY_INTERVAL_MS / MS_PER_SECOND));
  }
}

// Retries a sensor that hasn't answered yet, every RADAR_RETRY_INTERVAL_MS, until it does.
void retryRadarWhenDue() {
  if (radarConfigured) {
    return;
  }
  uint32_t msSinceAttempt = millis() - radarLastAttemptMs;
  bool retryIsDue = (msSinceAttempt >= RADAR_RETRY_INTERVAL_MS);
  if (retryIsDue) {
    tryStartRadar();
  }
}

// ==== C4002 reports and occupancy ====

// Returns the layout of the latest detection report, identified by its length, or nullptr
// when the length matches neither layout.
const RadarReportLayout *findRadarReportLayout() {
  bool packedLayout = (radarLastReportDataLength == RADAR_REPORT_PACKED_LENGTH);
  bool alignedLayout = (radarLastReportDataLength == RADAR_REPORT_ALIGNED_LENGTH);
  if (packedLayout) {
    return &RADAR_REPORT_PACKED_LAYOUT;
  }
  if (alignedLayout) {
    return &RADAR_REPORT_ALIGNED_LAYOUT;
  }
  return nullptr;
}

// Reads one target of the latest report from its place in the layout; a target with energy 0
// is not in the report.
RadarTarget readRadarTarget(uint8_t distanceIndex, uint8_t energyIndex) {
  RadarTarget target;
  target.distanceCm = readLittleEndianUint16(radarLastReportData, distanceIndex);
  target.energy = radarLastReportData[energyIndex];
  target.seen = (target.energy > 0);
  return target;
}

// Reads the motion and presence targets of the latest report. With an unknown report layout
// their distances can't be read, so the overall state stands in for them and both are placed
// at the edge of the sensor's range, where only the LED with the farthest trigger distance
// counts them.
void readRadarTargets(uint8_t targetState, RadarTarget &motion, RadarTarget &presence) {
  const RadarReportLayout *layout = findRadarReportLayout();
  if (layout != nullptr) {
    motion = readRadarTarget(layout->motionDistanceIndex, layout->motionEnergyIndex);
    presence = readRadarTarget(layout->presenceDistanceIndex, layout->presenceEnergyIndex);
    return;
  }
  uint16_t sensorRangeCm = calculateSensorRangeCm();
  motion.seen = (targetState == eMotion);
  motion.distanceCm = sensorRangeCm;
  motion.energy = 0;
  presence.seen = (targetState == ePresence);
  presence.distanceCm = sensorRangeCm;
  presence.energy = 0;
}

// Updates one LED's zone from the latest report's targets, and in motion activated mode turns
// the LED on when someone arrives in its zone. The rules, checked on every report:
//   arrive: the motion target within the LED's own trigger distance occupies an empty zone,
//           whatever the sensor's overall state
//   hold:   an occupied zone stays occupied while the motion or presence target is within the
//           hold distance (calculateZoneHoldRangeCm), the farther trigger distance
//   leave:  updateZoneOccupancy() empties a zone held by nothing for the LED's off delay
//   off:    in motion activated mode an off command empties the zone at once (clearZoneByCommand)
//   mode:   a change of light mode empties the zone at once (changeLedLightMode), including the
//           switch to always off that an off command makes in always on mode
// Zones are tracked in every light mode.
void handleZoneDetection(uint8_t led, const RadarTarget &motion, const RadarTarget &presence) {
  uint16_t zoneRangeCm = settings.triggerRangeCm[led];
  uint16_t holdRangeCm = calculateZoneHoldRangeCm();
  bool motionInZone = motion.seen && (motion.distanceCm <= zoneRangeCm);
  bool motionWithinHold = motion.seen && (motion.distanceCm <= holdRangeCm);
  bool presenceWithinHold = presence.seen && (presence.distanceCm <= holdRangeCm);
  bool targetWithinHold = motionWithinHold || presenceWithinHold;
  bool holdKeepsZoneOccupied = zoneOccupied[led] && targetWithinHold;
  bool detected = motionInZone || holdKeepsZoneOccupied;
  if (!detected) {
    return;
  }
  zoneLastDetectionMs[led] = millis();
  if (zoneOccupied[led]) {
    return;
  }
  // an empty zone is only ever occupied by motion, so the motion target is what arrived
  zoneOccupied[led] = true;
  const char *ledName = LED_NAMES[led];
  uint16_t arrivalDistanceCm = motion.distanceCm;
  uint8_t lightMode = settings.lightMode[led];
  bool motionActivated = (lightMode == LIGHT_MODE_MOTION);
  if (!motionActivated) {
    const char *modeName = lightModeName(lightMode);
    logMessage("motion at %ucm: %s in %s mode", arrivalDistanceCm, ledName, modeName);
    return;
  }
  // turn on only when the LED is off or on its way off;
  // an LED that is already on keeps its current level
  bool ledOnOrFadingOn = ledIsOnOrFadingOn(led);
  if (ledOnOrFadingOn) {
    logMessage("motion at %ucm: %s already on", arrivalDistanceCm, ledName);
    return;
  }
  turnLedOn(led, settings.led0OnLevel);
  char reason[LOG_TEXT_LENGTH];
  snprintf(reason, sizeof(reason), "motion at %ucm", arrivalDistanceCm);
  logLedTurningOn(led, reason);
}

// Handles a detection report: while the sensor reports anyone at all, each LED's zone is
// updated from the report's motion and presence targets. A report of no target changes
// nothing (its target fields may be left over); the zones empty through their off delays.
void handleRadarTarget(uint8_t targetState) {
  radarTargetState = targetState;
  bool motionDetected = (targetState == eMotion);
  bool presenceDetected = (targetState == ePresence);
  bool targetDetected = motionDetected || presenceDetected;
  if (!targetDetected) {
    return;
  }
  RadarTarget motion;
  RadarTarget presence;
  readRadarTargets(targetState, motion, presence);
  for (uint8_t led = 0; led < LED_COUNT; led++) {
    handleZoneDetection(led, motion, presence);
  }
}

// Keeps the data bytes of a detection report for the status reply and the zones.
void storeRadarReportData(uint16_t frameLength) {
  // the frame's data length counts the 4-byte data header, the data itself ends before the checksum
  uint16_t declaredDataLength = readLittleEndianUint16(radarFrameBuffer, RADAR_FRAME_DATA_LENGTH_INDEX);
  uint16_t reportDataLength = 0;
  if (declaredDataLength > RADAR_DATA_HEADER_LENGTH) {
    reportDataLength = declaredDataLength - RADAR_DATA_HEADER_LENGTH;
  }
  uint16_t bytesBeforeChecksum = frameLength - RADAR_FRAME_CHECKSUM_LENGTH;
  uint16_t dataBytesInFrame = bytesBeforeChecksum - RADAR_FRAME_DATA_INDEX;
  if (reportDataLength > dataBytesInFrame) {
    reportDataLength = dataBytesInFrame;
  }
  if (reportDataLength > RADAR_REPORT_DATA_MAX) {
    reportDataLength = RADAR_REPORT_DATA_MAX;
  }
  radarLastReportDataLength = (uint8_t)reportDataLength;
  memcpy(radarLastReportData, &radarFrameBuffer[RADAR_FRAME_DATA_INDEX], radarLastReportDataLength);
  radarLastReportMs = millis();
  radarHasReport = true;
}

// Validates a complete frame and acts on detection reports; other frames are ignored.
void processRadarFrame() {
  uint16_t frameLength = radarFrameExpectedLength;
  // the checksum covers every byte before it
  uint16_t checksumIndex = frameLength - RADAR_FRAME_CHECKSUM_LENGTH;
  uint16_t calculatedChecksum = sumBytes(radarFrameBuffer, checksumIndex);
  uint16_t receivedChecksum = readLittleEndianUint16(radarFrameBuffer, checksumIndex);
  bool checksumMatches = (calculatedChecksum == receivedChecksum);
  if (!checksumMatches) {
    radarFramesBadChecksum = radarFramesBadChecksum + 1;
    return;
  }
  radarFramesValid = radarFramesValid + 1;
  // only detection-result notifications carry the target state
  uint8_t frameType = radarFrameBuffer[RADAR_FRAME_TYPE_INDEX];
  uint8_t frameCommand = radarFrameBuffer[RADAR_FRAME_COMMAND_INDEX];
  bool isNotification = (frameType == FRAME_TYPE_NOTIFICATION);
  bool isDetectionResult = (frameCommand == NOTE_RESULT_CMD);
  bool isDetectionReport = isNotification && isDetectionResult;
  if (!isDetectionReport) {
    return;
  }
  bool longEnough = (frameLength >= RADAR_REPORT_MIN_LENGTH);
  if (!longEnough) {
    return;
  }
  storeRadarReportData(frameLength);
  uint8_t targetState = radarFrameBuffer[RADAR_FRAME_DATA_INDEX];
  handleRadarTarget(targetState);
}

// Feeds one received byte into the frame parser: syncs on the 4-byte header, reads the frame
// length, and processes the frame once it is complete. Corrupt lengths restart the search.
void processRadarByte(uint8_t receivedByte) {
  bool readingHeader = (radarFrameReceived < RADAR_FRAME_HEADER_LENGTH);
  if (readingHeader) {
    uint8_t expectedByte = RADAR_FRAME_HEADER[radarFrameReceived];
    bool headerContinues = (receivedByte == expectedByte);
    bool headerRestarts = (receivedByte == RADAR_FRAME_HEADER[0]);
    if (headerContinues) {
      radarFrameBuffer[radarFrameReceived] = receivedByte;
      radarFrameReceived = radarFrameReceived + 1;
    } else if (headerRestarts) {
      radarFrameBuffer[0] = receivedByte;
      radarFrameReceived = 1;
    } else {
      resetRadarFrameParser();
    }
    return;
  }
  // bounds guard: a frame never outgrows the buffer, its length is checked below
  bool bufferFull = (radarFrameReceived >= RADAR_FRAME_MAX);
  if (bufferFull) {
    resetRadarFrameParser();
    return;
  }
  radarFrameBuffer[radarFrameReceived] = receivedByte;
  radarFrameReceived = radarFrameReceived + 1;
  bool lengthFieldComplete = (radarFrameReceived == RADAR_FRAME_LENGTH_FIELD_END);
  if (lengthFieldComplete) {
    radarFrameExpectedLength = readLittleEndianUint16(radarFrameBuffer, RADAR_FRAME_LENGTH_INDEX);
    bool lengthTooShort = (radarFrameExpectedLength < RADAR_FRAME_MIN_LENGTH);
    bool lengthTooLong = (radarFrameExpectedLength > RADAR_FRAME_MAX);
    if (lengthTooShort || lengthTooLong) {
      resetRadarFrameParser(); // corrupt length, resync
    }
    return;
  }
  bool pastLengthField = (radarFrameReceived > RADAR_FRAME_LENGTH_FIELD_END);
  bool allBytesReceived = (radarFrameReceived >= radarFrameExpectedLength);
  bool frameComplete = pastLengthField && allBytesReceived;
  if (frameComplete) {
    processRadarFrame();
    resetRadarFrameParser();
  }
}

// Non-blocking reader for the sensor's report frames, limited to RADAR_READ_BYTES_PER_LOOP
// bytes per superloop pass so the rest of the loop keeps running.
void readRadar() {
  for (uint8_t bytesRead = 0; bytesRead < RADAR_READ_BYTES_PER_LOOP; bytesRead++) {
    int bytesWaiting = Serial1.available();
    if (bytesWaiting <= 0) {
      break;
    }
    int receivedValue = Serial1.read();
    uint8_t receivedByte = (uint8_t)receivedValue;
    processRadarByte(receivedByte);
  }
}

// Marks an LED's zone vacant once nothing has been detected in it for the LED's off delay, and
// in motion activated mode turns the LED off.
void updateZoneOccupancy(uint8_t led) {
  if (!zoneOccupied[led]) {
    return;
  }
  uint32_t msSinceDetection = millis() - zoneLastDetectionMs[led];
  uint32_t zoneHoldMs = calculateZoneHoldMs(led);
  bool stillHeld = (msSinceDetection < zoneHoldMs);
  if (stillHeld) {
    return;
  }
  zoneOccupied[led] = false;
  bool motionActivated = (settings.lightMode[led] == LIGHT_MODE_MOTION);
  bool ledOnOrFadingOn = ledIsOnOrFadingOn(led);
  bool turnOff = motionActivated && ledOnOrFadingOn;
  uint16_t holdRangeCm = calculateZoneHoldRangeCm();
  char reason[LOG_TEXT_LENGTH];
  snprintf(reason, sizeof(reason), "nothing within %ucm for %us",
           holdRangeCm, settings.offDelaySeconds[led]);
  if (turnOff) {
    turnLedOff(led);
    logLedTurningOff(led, reason);
  } else {
    const char *ledName = LED_NAMES[led];
    logMessage("%s: %s zone vacant", reason, ledName);
  }
}

// Checks every LED's zone for the end of its off delay; called from the superloop.
void updateOccupancy() {
  for (uint8_t led = 0; led < LED_COUNT; led++) {
    updateZoneOccupancy(led);
  }
}

// ==== status and log replies ====

// Returns names[index], or the fallback when the index is outside the table.
const char *lookupName(const char *const names[], uint8_t nameCount, uint8_t index, const char *fallback) {
  bool inTable = (index < nameCount);
  if (!inTable) {
    return fallback;
  }
  return names[index];
}

// Returns a readable name for a sensitivity (threshold group).
const char *sensitivityName(uint8_t thresholdGroup) {
  return lookupName(SENSITIVITY_NAMES, SENSITIVITY_NAME_COUNT, thresholdGroup, "read failed");
}

// Returns a readable name for a sensor indicator LED mode.
const char *ledModeName(eLedMode_t ledMode) {
  if (ledMode == eLedOn) {
    return "on";
  }
  if (ledMode == eLedOff) {
    return "off";
  }
  return "?";
}

// Appends the target distances and energies, and the motion target's speed, from the latest
// report, decoded with the given layout.
void appendRadarReadings(const RadarReportLayout &layout) {
  uint16_t presenceDistanceCm = readLittleEndianUint16(radarLastReportData, layout.presenceDistanceIndex);
  uint8_t presenceEnergy = radarLastReportData[layout.presenceEnergyIndex];
  uint16_t motionDistanceCm = readLittleEndianUint16(radarLastReportData, layout.motionDistanceIndex);
  uint16_t motionSpeedBits = readLittleEndianUint16(radarLastReportData, layout.motionSpeedIndex);
  int16_t motionSpeedCmPerSecond = (int16_t)motionSpeedBits;
  uint8_t motionEnergy = radarLastReportData[layout.motionEnergyIndex];
  appendBodyField("presence target:", "%u cm, energy %u\n", presenceDistanceCm, presenceEnergy);
  appendBodyField("motion target:", "%u cm, energy %u, speed %d cm/s\n",
                  motionDistanceCm, motionEnergy, motionSpeedCmPerSecond);
}

// Appends the sensor's state, report counters, current target and latest readings.
void appendRadarSensorStatus(uint32_t nowMs) {
  const char *sensorDescription = "not answering yet, retrying";
  if (radarConfigured) {
    sensorDescription = "configured";
  }
  appendBodyField("sensor:", "%s\n", sensorDescription);
  unsigned long framesValid = radarFramesValid;
  unsigned long framesBadChecksum = radarFramesBadChecksum;
  if (radarHasReport) {
    uint32_t reportAgeMs = nowMs - radarLastReportMs;
    uint32_t ageWholeSeconds = reportAgeMs / MS_PER_SECOND;
    uint32_t ageRemainderMs = reportAgeMs % MS_PER_SECOND;
    uint32_t ageTenths = ageRemainderMs / MS_PER_TENTH_SECOND;
    appendBodyField("reports:", "%lu ok, %lu bad checksum, last %lu.%lus ago\n",
                    framesValid, framesBadChecksum, (unsigned long)ageWholeSeconds, (unsigned long)ageTenths);
  } else {
    appendBodyField("reports:", "%lu ok, %lu bad checksum, no detection report yet\n",
                    framesValid, framesBadChecksum);
  }
  const char *currentTargetName = lookupName(TARGET_NAMES, TARGET_NAME_COUNT, radarTargetState, "unknown");
  appendBodyField("target:", "%s (%u)\n", currentTargetName, radarTargetState);
  const RadarReportLayout *layout = findRadarReportLayout();
  if (layout != nullptr) {
    appendRadarReadings(*layout);
  } else if (radarHasReport) {
    appendBodyField("readings:", "unknown report layout (%u data bytes)\n", radarLastReportDataLength);
  }
}

// Appends an LED's zone, with a countdown to vacant while it is occupied: "vacant (on within
// 30 cm)", or "occupied (held within 150 cm), last detection 2s ago, vacant in 13s".
void appendZoneStatus(uint32_t nowMs, uint8_t led) {
  char label[STATUS_LABEL_SIZE];
  snprintf(label, sizeof(label), "%s zone:", LED_NAMES[led]);
  uint16_t zoneRangeCm = settings.triggerRangeCm[led];
  uint16_t holdRangeCm = calculateZoneHoldRangeCm();
  if (!zoneOccupied[led]) {
    appendBodyField(label, "vacant (on within %u cm)\n", zoneRangeCm);
    return;
  }
  uint32_t msSinceDetection = nowMs - zoneLastDetectionMs[led];
  uint32_t zoneHoldMs = calculateZoneHoldMs(led);
  uint32_t secondsSinceDetection = msSinceDetection / MS_PER_SECOND;
  uint32_t secondsUntilVacant = 0;
  bool holdRemaining = (msSinceDetection < zoneHoldMs);
  if (holdRemaining) {
    uint32_t msUntilVacant = zoneHoldMs - msSinceDetection;
    secondsUntilVacant = msUntilVacant / MS_PER_SECOND;
  }
  appendBodyField(label, "occupied (held within %u cm), last detection %lus ago, vacant in %lus\n",
                  holdRangeCm, (unsigned long)secondsSinceDetection, (unsigned long)secondsUntilVacant);
}

// Appends each LED's zone and output: LED0's levels (and a fade preview while one runs), LED1's
// on or off.
void appendOccupancyStatus(uint32_t nowMs) {
  appendZoneStatus(nowMs, LED0);
  const char *previewNote = "";
  bool previewRunning = (fadePreviewPhase != FADE_PREVIEW_IDLE);
  if (previewRunning) {
    previewNote = ", fade preview";
  }
  appendBodyField("LED0:", "level %d, target %d, on level %d%s\n",
                  pwmLED0Level, pwmLED0TargetLevel, settings.led0OnLevel, previewNote);
  appendZoneStatus(nowMs, LED1);
  const char *led1StateName = "off";
  if (led1On) {
    led1StateName = "on";
  }
  appendBodyField("LED1:", "%s\n", led1StateName);
}

// Appends one LED's stored settings on one line: light mode, trigger distance and off delay.
void appendLedSettingsStatus(uint8_t led) {
  char label[STATUS_LABEL_SIZE];
  snprintf(label, sizeof(label), "  %s:", LED_NAMES[led]);
  uint8_t lightMode = settings.lightMode[led];
  const char *modeName = lightModeName(lightMode);
  appendBodyField(label, "mode %u (%s), within %u cm, off delay %u s\n",
                  lightMode, modeName, settings.triggerRangeCm[led], settings.offDelaySeconds[led]);
}

// Appends the stored settings and whether an EEPROM write is pending.
void appendSettingsStatus(uint32_t nowMs) {
  appendBody("settings:\n");
  appendLedSettingsStatus(LED0);
  uint32_t fullFadeTenths = led0FullFadeTenths(settings.led0FadeTime);
  uint32_t fullFadeWholeSeconds = fullFadeTenths / TENTHS_PER_SECOND;
  uint32_t fullFadeRemainderTenths = fullFadeTenths % TENTHS_PER_SECOND;
  appendBodyField("  LED0 fade:", "time %u, %lu.%lu s from off to full\n", settings.led0FadeTime,
                  (unsigned long)fullFadeWholeSeconds, (unsigned long)fullFadeRemainderTenths);
  appendLedSettingsStatus(LED1);
  uint16_t sensorRangeCm = calculateSensorRangeCm();
  appendBodyField("  detect range:", "%u-%u cm (sent to the sensor)\n", RADAR_RANGE_CLOSEST_CM, sensorRangeCm);
  if (settingsSavePending) {
    uint32_t msSinceLastSave = nowMs - settingsLastSaveMs;
    uint32_t secondsUntilWrite = 0;
    bool intervalRemaining = (msSinceLastSave < SETTINGS_SAVE_INTERVAL_MS);
    if (intervalRemaining) {
      uint32_t msUntilWrite = SETTINGS_SAVE_INTERVAL_MS - msSinceLastSave;
      secondsUntilWrite = msUntilWrite / MS_PER_SECOND;
    }
    appendBodyField("  EEPROM:", "pending, writes in %lus\n", (unsigned long)secondsUntilWrite);
  } else {
    appendBodyField("  EEPROM:", "saved\n");
  }
}

// Appends the clock (TimeSync.h): the local date and time (or that it is not set), how long
// ago it was last synced, and when the server is asked next.
void appendClockStatus() {
  appendBody("clock:\n");
  char clockText[CLOCK_TEXT_SIZE];
  formatClockText(clockText, sizeof(clockText));
  appendBodyField("  time:", "%s\n", clockText);
  if (clockIsValid()) {
    uint32_t secondsSinceSync = clockSecondsSinceSync();
    appendBodyField("  last sync:", "%lu s ago\n", (unsigned long)secondsSinceSync);
  } else {
    appendBodyField("  last sync:", "never\n");
  }
  char syncStateText[TIME_SYNC_STATE_TEXT_SIZE];
  formatTimeSyncState(syncStateText, sizeof(syncStateText));
  appendBodyField("  next sync:", "%s\n", syncStateText);
}

// Appends the fixed configuration sent to the sensor at boot.
void appendFixedRadarConfiguration() {
  uint8_t reportPeriodWholeSeconds = RADAR_REPORT_PERIOD / TENTHS_PER_SECOND;
  uint8_t reportPeriodTenths = RADAR_REPORT_PERIOD % TENTHS_PER_SECOND;
  const char *motionSensitivityName = sensitivityName(RADAR_MOTION_SENSITIVITY);
  const char *presenceSensitivityName = sensitivityName(RADAR_PRESENCE_SENSITIVITY);
  appendBody("fixed configuration:\n");
  appendBodyField("  report period:", "%u.%u s\n", reportPeriodWholeSeconds, reportPeriodTenths);
  const char *resolutionName = "80 cm gates";
  if (RADAR_RESOLUTION == eResolution20Cm) {
    resolutionName = "20 cm gates";
  }
  appendBodyField("  resolution:", "%s\n", resolutionName);
  appendBodyField("  disappear delay:", "%u s\n", RADAR_DISAPPEAR_DELAY_S);
  appendBodyField("  motion sens.:", "%s\n", motionSensitivityName);
  appendBodyField("  presence sens.:", "%s", presenceSensitivityName);
}

// Appends what the sensor itself holds, read back with its reports paused so the replies
// aren't mixed with reports. Each setting is read on its own, which leaves the light
// sensor's threshold unread.
void appendSensorReadBack() {
  appendBody("\nread from C4002:\n");
  bool paused = configureRadarSetting(RADAR_SETTING_REPORTS_PAUSED);
  if (!paused) {
    appendBody("  sensor did not respond");
    return;
  }
  sDetectRange_t detectRange = radarSensor.getDetectRange();
  uint16_t disappearDelaySeconds = radarSensor.getTargetDisappearDelay();
  eThreshGroup_t motionSensitivity = radarSensor.getSensitivity(eMotionDistGate);
  eThreshGroup_t presenceSensitivity = radarSensor.getSensitivity(ePresenceDistGate);
  eResolutionMode_t resolutionMode = radarSensor.getResolutionMode();
  eOutpinMode_t outPinMode = radarSensor.getOutPinMode();
  sLedStatus_t ledStatus = radarSensor.getLedStatus();
  configureRadarSetting(RADAR_SETTING_REPORTS_RESUMED);
  const char *resolutionName = "80 cm gates";
  if (resolutionMode == eResolution20Cm) {
    resolutionName = "20 cm gates";
  }
  const char *motionSensitivityName = sensitivityName(motionSensitivity);
  const char *presenceSensitivityName = sensitivityName(presenceSensitivity);
  const char *runLedName = ledModeName(ledStatus.runLed);
  const char *outLedName = ledModeName(ledStatus.outLed);
  unsigned int outPinModeNumber = (unsigned int)outPinMode;
  appendBodyField("  detect range:", "%u-%u cm\n", detectRange.closest, detectRange.farthest);
  appendBodyField("  disappear delay:", "%u s\n", disappearDelaySeconds);
  appendBodyField("  motion sens.:", "%s\n", motionSensitivityName);
  appendBodyField("  presence sens.:", "%s\n", presenceSensitivityName);
  appendBodyField("  resolution:", "%s\n", resolutionName);
  appendBodyField("  OUT pin mode:", "%u\n", outPinModeNumber);
  appendBodyField("  LEDs:", "run %s, out %s", runLedName, outLedName);
}

// Replies with the radar's live status and settings; with readSensorConfiguration the
// sensor's stored configuration is read back too.
void writeRadarStatus(bool readSensorConfiguration) {
  startBodyReply();
  uint32_t nowMs = millis();
  appendRadarSensorStatus(nowMs);
  appendOccupancyStatus(nowMs);
  appendSettingsStatus(nowMs);
  appendClockStatus();
  appendFixedRadarConfiguration();
  if (readSensorConfiguration) {
    appendSensorReadBack();
  }
}

// Replies with the newest log entries, oldest first, one per line (0 = every stored entry).
void writeLog(uint16_t requestedEntries) {
  startBodyReply();
  uint8_t entriesToShow = logEntryCount;
  bool limitRequested = (requestedEntries != 0);
  bool limitWithinStored = (requestedEntries <= logEntryCount);
  if (limitRequested && limitWithinStored) {
    entriesToShow = (uint8_t)requestedEntries;
  }
  if (entriesToShow == 0) {
    appendBody("(log empty)");
    return;
  }
  // the oldest entry shown sits entriesToShow places behind the next write position
  uint16_t oldestShownOffset = LOG_CAPACITY - entriesToShow;
  for (uint8_t position = 0; position < entriesToShow; position++) {
    uint16_t unwrappedIndex = logNextIndex + oldestShownOffset + position;
    uint16_t bufferIndex = unwrappedIndex % LOG_CAPACITY;
    const LogEntry &entry = logBuffer[bufferIndex];
    char timestamp[TIMESTAMP_TEXT_SIZE];
    formatUptime(timestamp, sizeof(timestamp), entry.uptimeMs);
    uint16_t entryNumber = position + 1;
    bool isLastEntry = (entryNumber == entriesToShow);
    const char *lineEnding = "\n";
    if (isLastEntry) {
      lineEnding = "";
    }
    appendBody("%s  %s%s", timestamp, entry.text, lineEnding);
  }
}

// ==== commands ====

// Replies with both LEDs' on states as "<LED0>~<LED1>": 1 while on or fading on, 0 while off
// or fading off. "1~0" = LED0 on, LED1 off.
void replyWithLedStates() {
  int16_t led0State = ledOnState(LED0);
  int16_t led1State = ledOnState(LED1);
  snprintf(commandReplyOut, sizeof(commandReplyOut), "%d~%d", led0State, led1State);
}

// Empties an LED's zone if it is occupied, ending its off delay countdown, so the zone is
// vacant at once and only the next motion within the LED's trigger distance occupies it
// again. reason starts the log line: clearZone(LED1, "http") logs
// "http: LED1 zone vacant, off delay cleared".
void clearZone(uint8_t led, const char *reason) {
  if (!zoneOccupied[led]) {
    return;
  }
  zoneOccupied[led] = false;
  const char *ledName = LED_NAMES[led];
  logMessage("%s: %s zone vacant, off delay cleared", reason, ledName);
}

// Empties an occupied zone for an off command in motion activated mode (clearZone), so the
// next motion within the LED's trigger distance turns it on again.
void clearZoneByCommand(uint8_t led) {
  bool motionActivated = (settings.lightMode[led] == LIGHT_MODE_MOTION);
  if (!motionActivated) {
    return;
  }
  clearZone(led, "http");
}

// Changes an LED's light mode and schedules the EEPROM save. The LED's zone is emptied
// (clearZone), so motion activated starts vacant and dark until the next motion within the
// LED's trigger distance, then the LED goes straight to what the new mode calls for. The mode
// already in force changes nothing. changeLedLightMode(LED1, LIGHT_MODE_ALWAYS_OFF)
void changeLedLightMode(uint8_t led, uint8_t newMode) {
  bool modeChanged = (newMode != settings.lightMode[led]);
  if (!modeChanged) {
    return;
  }
  settings.lightMode[led] = newMode;
  markSettingsChanged();
  clearZone(led, "http");
  applyLightMode(led);
}

// Turns an LED off for a command (?2,0,0~, ?14,0,0~, ?18,0,0~), by its light mode:
//   always on:        switches the LED to always off mode, which turns it off and keeps it off
//   motion activated: turns it off and empties its zone (clearZoneByCommand), staying in motion
//                     activated mode, so the next motion within its trigger distance turns it on
//   always off:       already off, nothing changes
// LED0 fades off, LED1 switches off.
void turnLedOffByCommand(uint8_t led) {
  bool alwaysOn = (settings.lightMode[led] == LIGHT_MODE_ALWAYS_ON);
  if (alwaysOn) {
    const char *ledName = LED_NAMES[led];
    logMessage("http: %s off, lightMode set to %u (always off)", ledName, LIGHT_MODE_ALWAYS_OFF);
    changeLedLightMode(led, LIGHT_MODE_ALWAYS_OFF);
    return;
  }
  turnLedOff(led);
  logLedTurningOff(led, "http");
  clearZoneByCommand(led);
}

// Turns an LED on for a command when its light mode allows it (see commandMayTurnLedOn). LED0
// fades on to full brightness without changing its on level, LED1 switches on.
void turnLedOnByCommand(uint8_t led) {
  bool mayTurnOn = commandMayTurnLedOn(led);
  if (mayTurnOn) {
    turnLedOn(led, PWM_MAX_LEVEL);
    logLedTurningOn(led, "http");
  } else {
    const char *ledName = LED_NAMES[led];
    const char *reason = ledStaysOffReason(led);
    logMessage("http: %s stays off (%s)", ledName, reason);
  }
}

// Replies with LED0's brightness (command 2, action 2): the level it is on at or fading to
// while it is on, and the on level it will come on at next while it is off. A fade preview
// leaves it out (led0SettledLevel).
void replyWithBrightness() {
  bool led0OnOrFadingOn = ledIsOnOrFadingOn(LED0);
  int16_t brightness = settings.led0OnLevel;
  if (led0OnOrFadingOn) {
    brightness = led0SettledLevel();
  }
  replyWithNumber(brightness);
}

// LED0 controls (command 2): fade off, fade on, read the brightness, read the sensor's target
// state, read whether LED0 is on. The fades reply with the level LED0 ends at.
void runLightCommand(uint16_t action) {
  switch (action) {
    case LIGHT_ACTION_FADE_OFF: {
      turnLedOffByCommand(LED0);
      int16_t endLevel = led0SettledLevel();
      replyWithNumber(endLevel);
      break;
    }
    case LIGHT_ACTION_FADE_ON: {
      turnLedOnByCommand(LED0);
      int16_t endLevel = led0SettledLevel();
      replyWithNumber(endLevel);
      break;
    }
    case LIGHT_ACTION_READ_LEVEL:
      replyWithBrightness();
      break;
    case LIGHT_ACTION_READ_TARGET_STATE:
      replyWithNumber(radarTargetState);
      break;
    case LIGHT_ACTION_READ_ON_STATE: {
      int16_t led0State = ledOnState(LED0);
      replyWithNumber(led0State);
      break;
    }
    default:
      replyWithNumber(0);
      break;
  }
}

// LED1 controls (command 14): off, on, or read whether it is on. Each replies with LED1's state
// afterwards, 1 on or 0 off; unknown actions leave the reply empty (400 ERR).
void runLed1Command(uint16_t action) {
  switch (action) {
    case LED1_ACTION_OFF:
      turnLedOffByCommand(LED1);
      break;
    case LED1_ACTION_ON:
      turnLedOnByCommand(LED1);
      break;
    case LED1_ACTION_READ_ON_STATE:
      break;
    default:
      return;
  }
  int16_t led1State = ledOnState(LED1);
  replyWithNumber(led1State);
}

// Both LEDs at once (command 18): all off, all on, or read both states. Each LED follows its own
// light mode exactly as its own off and on commands do, and the reply is both states afterwards
// ("<LED0>~<LED1>"); unknown actions leave the reply empty (400 ERR).
void runAllLedsCommand(uint16_t action) {
  switch (action) {
    case ALL_LEDS_ACTION_OFF:
      for (uint8_t led = 0; led < LED_COUNT; led++) {
        turnLedOffByCommand(led);
      }
      break;
    case ALL_LEDS_ACTION_ON:
      for (uint8_t led = 0; led < LED_COUNT; led++) {
        turnLedOnByCommand(led);
      }
      break;
    case ALL_LEDS_ACTION_READ_ON_STATES:
      break;
    default:
      return;
  }
  replyWithLedStates();
}

// Direct level control of LED0 (command 3). A non-zero level becomes the on level, the level
// motion and always on fade in to, saved with the settings (at most every 7 minutes, see
// saveSettingsWhenDue). LED0 jumps to the level (cancelling any fade, a fade preview too)
// when its light mode allows it; otherwise it is left as it is:
//   - always off mode, or motion activated with its zone empty and LED0 off: the level is only
//     kept for the next time LED0 comes on, and the reply is that kept level
//   - always on mode: a level of 0 is ignored, and the reply is the level LED0 stays at
void setPwmLED0Directly(uint16_t requestedLevel) {
  int16_t signedRequestedLevel = (int16_t)requestedLevel;
  int16_t level = clampPwmLevel(signedRequestedLevel);
  bool turnsLightOn = (level > 0);
  bool onLevelChanged = (level != settings.led0OnLevel);
  if (turnsLightOn && onLevelChanged) {
    settings.led0OnLevel = (uint8_t)level;
    markSettingsChanged();
  }
  bool mayTurnOn = commandMayTurnLedOn(LED0);
  bool mayTurnOff = commandMayTurnLedOff(LED0);
  bool keptForNextTime = turnsLightOn && !mayTurnOn;
  bool keptOn = !turnsLightOn && !mayTurnOff;
  if (keptForNextTime) {
    const char *reason = ledStaysOffReason(LED0);
    logMessage("http: LED0 on level set to %d, stays off (%s)", settings.led0OnLevel, reason);
    replyWithNumber(settings.led0OnLevel);
    return;
  }
  if (keptOn) {
    logMessage("http: LED0 stays on (always on mode)");
    int16_t keptLevel = led0SettledLevel();
    replyWithNumber(keptLevel);
    return;
  }
  endFadePreview();
  setPwmLED0(level);
  pwmLED0TargetLevel = pwmLED0Level;
  logMessage("http: LED0 set to %d", pwmLED0Level);
  replyWithNumber(pwmLED0Level);
}

// Finishes an accepted settings change: schedules the EEPROM save, logs the change and replies
// with the new value.
void completeSettingChange(const char *settingName, uint16_t newValue, const char *unit) {
  markSettingsChanged();
  logMessage("http: %s set to %u%s", settingName, newValue, unit);
  int16_t replyValue = (int16_t)newValue;
  replyWithNumber(replyValue);
}

// As completeSettingChange, for one LED's setting, logged as "LED1 offDelay".
void completeLedSettingChange(uint8_t led, const char *settingName, uint16_t newValue, const char *unit) {
  char ledSettingName[LOG_TEXT_LENGTH];
  snprintf(ledSettingName, sizeof(ledSettingName), "%s %s", LED_NAMES[led], settingName);
  completeSettingChange(ledSettingName, newValue, unit);
}

// Sets an LED's trigger distance (command 5 for LED0, 15 for LED1): 1-490 cm. When the change
// moves the farther of the two distances, the sensor gets the new detect range. Invalid values
// leave the reply empty, which returns 400 ERR.
void setLedTriggerRange(uint8_t led, uint16_t requestedCm) {
  bool valid = triggerRangeValid(requestedCm);
  if (!valid) {
    return;
  }
  uint16_t previousSensorRangeCm = calculateSensorRangeCm();
  settings.triggerRangeCm[led] = requestedCm;
  uint16_t newSensorRangeCm = calculateSensorRangeCm();
  bool sensorRangeChanged = (newSensorRangeCm != previousSensorRangeCm);
  if (sensorRangeChanged) {
    updateRadarRange();
  }
  completeLedSettingChange(led, "triggerRange", settings.triggerRangeCm[led], "cm");
}

// Sets an LED's off delay in seconds (command 7 for LED0, 16 for LED1): 1-9999 s. An occupied
// zone uses the new delay straight away.
void setLedOffDelay(uint8_t led, uint16_t requestedSeconds) {
  bool valid = offDelayValid(requestedSeconds);
  if (!valid) {
    return;
  }
  settings.offDelaySeconds[led] = requestedSeconds;
  completeLedSettingChange(led, "offDelay", settings.offDelaySeconds[led], "s");
}

// Sets LED0's fade time (command 19): 1 (about 1 s from off to full) to 5 (about 15 s), used by
// every LED0 fade from then on, then shows it with a fade preview (startFadePreview). The fade
// time already set is taken again, so it previews again. Other values are rejected (400 ERR).
void setLed0FadeTime(uint16_t requestedTime) {
  bool atLeastMinimum = (requestedTime >= LED0_FADE_TIME_MIN);
  bool withinLimit = (requestedTime <= LED0_FADE_TIME_MAX);
  bool valid = atLeastMinimum && withinLimit;
  if (!valid) {
    return;
  }
  settings.led0FadeTime = (uint8_t)requestedTime;
  completeLedSettingChange(LED0, "fadeTime", settings.led0FadeTime, "");
  startFadePreview();
}

// Sets an LED's light mode (command 13 for LED0, 17 for LED1): 0 = always off, 1 = motion
// activated, 2 = always on, through changeLedLightMode (a new mode empties the LED's zone and
// takes the LED straight to what the mode calls for); other values are rejected (400 ERR).
void setLedLightMode(uint8_t led, uint16_t requestedMode) {
  bool valid = (requestedMode <= LIGHT_MODE_ALWAYS_ON);
  if (!valid) {
    return;
  }
  changeLedLightMode(led, (uint8_t)requestedMode);
  completeLedSettingChange(led, "lightMode", settings.lightMode[led], "");
}

// Reads settings (command 8): 0 replies
// "LED0 range~LED0 delay~LED0 mode~LED1 range~LED1 delay~LED1 mode~LED0 fade time"
// ("150~30~1~30~15~1~3"), a setting's command number (5, 7, 13, 15, 16, 17 or 19) replies with
// that setting. Unknown selectors leave the reply empty (400 ERR).
void replyWithSettings(uint16_t selector) {
  switch (selector) {
    case READ_ALL_SETTINGS:
      snprintf(commandReplyOut, sizeof(commandReplyOut), "%d~%d~%d~%d~%d~%d~%d",
               settings.triggerRangeCm[LED0], settings.offDelaySeconds[LED0], settings.lightMode[LED0],
               settings.triggerRangeCm[LED1], settings.offDelaySeconds[LED1], settings.lightMode[LED1],
               settings.led0FadeTime);
      break;
    case COMMAND_SET_LED0_RANGE:
      replyWithNumber(settings.triggerRangeCm[LED0]);
      break;
    case COMMAND_SET_LED0_OFF_DELAY:
      replyWithNumber(settings.offDelaySeconds[LED0]);
      break;
    case COMMAND_SET_LED0_MODE:
      replyWithNumber(settings.lightMode[LED0]);
      break;
    case COMMAND_SET_LED1_RANGE:
      replyWithNumber(settings.triggerRangeCm[LED1]);
      break;
    case COMMAND_SET_LED1_OFF_DELAY:
      replyWithNumber(settings.offDelaySeconds[LED1]);
      break;
    case COMMAND_SET_LED1_MODE:
      replyWithNumber(settings.lightMode[LED1]);
      break;
    case COMMAND_SET_LED0_FADE_TIME:
      replyWithNumber(settings.led0FadeTime);
      break;
    default:
      break;
  }
}

// Resets every setting to its default (command 12, value 1 to confirm; anything else is
// rejected with 400 ERR). The sensor gets the default detect range and each LED follows its
// default light mode straight away, the reset is saved to EEPROM like any other change, and the
// reply lists the restored settings.
void resetSettingsToDefaults(uint16_t confirmation) {
  bool confirmed = (confirmation == RESET_SETTINGS_CONFIRM);
  if (!confirmed) {
    return;
  }
  uint8_t previousLightModes[LED_COUNT];
  for (uint8_t led = 0; led < LED_COUNT; led++) {
    previousLightModes[led] = settings.lightMode[led];
  }
  applyDefaultSettings(settings);
  updateRadarRange();
  for (uint8_t led = 0; led < LED_COUNT; led++) {
    bool lightModeChanged = (settings.lightMode[led] != previousLightModes[led]);
    if (lightModeChanged) {
      applyLightMode(led);
    }
  }
  markSettingsChanged();
  logMessage("http: settings reset to defaults");
  replyWithSettings(READ_ALL_SETTINGS);
}

// Radar status (command 10): 0 = live status, 1 = also read the sensor back; others are invalid.
void runRadarStatusCommand(uint16_t mode) {
  bool validMode = (mode <= RADAR_STATUS_WITH_READ_BACK);
  if (!validMode) {
    return;
  }
  bool readSensorConfiguration = (mode == RADAR_STATUS_WITH_READ_BACK);
  writeRadarStatus(readSensorConfiguration);
}

// Time (command 20, the clock in TimeSync.h): 0 replies "<set>~<epoch>~<UTC offset>", as
// "1~1798570991~-18000" (the epoch in seconds since 1970 UTC, the offset in seconds, local time
// being their sum), or "0~0~0" while the clock is not set; 1 asks the server for the time now
// and replies 1 when the attempt was started, 0 when it was not (one is running, or Wi-Fi is
// down). Others are invalid.
void runTimeCommand(uint16_t action) {
  if (action == TIME_ACTION_SYNC_NOW) {
    int16_t startedReply = 0;
    if (wifiConnected) {
      bool started = requestTimeSyncNow();
      if (started) {
        startedReply = 1;
      }
    }
    replyWithNumber(startedReply);
    return;
  }
  if (action != TIME_ACTION_READ) {
    return;
  }
  uint32_t epochSeconds = clockEpochSeconds();
  int32_t utcOffsetSeconds = 0;
  unsigned int clockSet = 0;
  if (clockIsValid()) {
    utcOffsetSeconds = clockUtcOffsetAt(epochSeconds);
    clockSet = 1;
  }
  snprintf(commandReplyOut, sizeof(commandReplyOut), "%u~%lu~%ld",
           clockSet, (unsigned long)epochSeconds, (long)utcOffsetSeconds);
}

// Runs a decoded command and blinks the on-board LED. LED0's command numbers are kept from the
// single-LED firmware so existing clients keep working.
void runCommand(uint16_t command, uint16_t value) {
  blinkActivityLed();
  switch (command) {
    case COMMAND_LIGHT:
      runLightCommand(value);
      break;
    case COMMAND_SET_LEVEL:
      setPwmLED0Directly(value);
      break;
    case COMMAND_SET_LED0_RANGE:
      setLedTriggerRange(LED0, value);
      break;
    case COMMAND_SET_LED0_OFF_DELAY:
      setLedOffDelay(LED0, value);
      break;
    case COMMAND_READ_SETTINGS:
      replyWithSettings(value);
      break;
    case COMMAND_READ_LOG:
      writeLog(value);
      break;
    case COMMAND_RADAR_STATUS:
      runRadarStatusCommand(value);
      break;
    case COMMAND_RESET_SETTINGS:
      resetSettingsToDefaults(value);
      break;
    case COMMAND_SET_LED0_MODE:
      setLedLightMode(LED0, value);
      break;
    case COMMAND_LED1:
      runLed1Command(value);
      break;
    case COMMAND_SET_LED1_RANGE:
      setLedTriggerRange(LED1, value);
      break;
    case COMMAND_SET_LED1_OFF_DELAY:
      setLedOffDelay(LED1, value);
      break;
    case COMMAND_SET_LED1_MODE:
      setLedLightMode(LED1, value);
      break;
    case COMMAND_ALL_LEDS:
      runAllLedsCommand(value);
      break;
    case COMMAND_SET_LED0_FADE_TIME:
      setLed0FadeTime(value);
      break;
    case COMMAND_TIME:
      runTimeCommand(value);
      break;
    default:
      replyWithNumber(0);
      break;
  }
}

// Returns the position of the given delimiter occurrence (1 = first) in the command message,
// or COMMAND_DELIMITER_NOT_FOUND when the message has fewer delimiters.
uint8_t findCommandDelimiter(uint8_t occurrence) {
  uint8_t delimitersSeen = 0;
  for (uint8_t position = 0; position < COMMAND_MESSAGE_LENGTH; position++) {
    char character = commandMessageIn[position];
    if (character == NULL_TERMINATOR) {
      break;
    }
    if (character == COMMAND_FIELD_DELIMITER) {
      delimitersSeen = delimitersSeen + 1;
      if (delimitersSeen == occurrence) {
        return position;
      }
    }
  }
  return COMMAND_DELIMITER_NOT_FOUND;
}

// Parses the number in the field starting at startPosition. The field ends at a delimiter,
// the end of the message or after COMMAND_FIELD_MAX_DIGITS characters.
uint16_t parseCommandField(uint8_t startPosition) {
  char fieldText[COMMAND_FIELD_MAX_DIGITS + 1];
  uint8_t fieldLength = 0;
  uint8_t readPosition = startPosition;
  while (fieldLength < COMMAND_FIELD_MAX_DIGITS) {
    // bounds guard: the message is always terminated before its buffer ends
    bool insideMessage = (readPosition < COMMAND_MESSAGE_LENGTH);
    if (!insideMessage) {
      break;
    }
    char character = commandMessageIn[readPosition];
    bool reachedDelimiter = (character == COMMAND_FIELD_DELIMITER);
    bool reachedEnd = (character == NULL_TERMINATOR);
    if (reachedDelimiter || reachedEnd) {
      break;
    }
    fieldText[fieldLength] = character;
    fieldLength = fieldLength + 1;
    readPosition = readPosition + 1;
  }
  fieldText[fieldLength] = NULL_TERMINATOR;
  int parsedNumber = atoi(fieldText);
  uint16_t fieldValue = (uint16_t)parsedNumber;
  return fieldValue;
}

// Decodes "<command>,<unused>,<value>" and runs it; messages with fewer than two delimiters
// are logged and ignored.
void decodeCommandMessage() {
  uint8_t valueDelimiterPosition = findCommandDelimiter(COMMAND_VALUE_DELIMITER_OCCURRENCE);
  bool enoughDelimiters = (valueDelimiterPosition != COMMAND_DELIMITER_NOT_FOUND);
  if (!enoughDelimiters) {
    logMessage("invalid command frame: %s", commandMessageIn);
    return;
  }
  uint16_t command = parseCommandField(COMMAND_FIRST_FIELD_START);
  uint8_t valueStartPosition = valueDelimiterPosition + 1;
  uint16_t value = parseCommandField(valueStartPosition);
  runCommand(command, value);
}

// Collects the characters between '?' and '~' and decodes the message at the closing '~'.
// Characters beyond the message buffer are dropped.
void processCommandCharacter(char receivedCharacter) {
  if (!commandFrameReading) {
    bool frameStarts = (receivedCharacter == COMMAND_FRAME_START);
    if (frameStarts) {
      commandFrameReading = true;
      commandFramePosition = 0;
    }
    return;
  }
  bool frameEnds = (receivedCharacter == COMMAND_FRAME_END);
  if (frameEnds) {
    commandMessageIn[commandFramePosition] = NULL_TERMINATOR;
    commandFrameReading = false;
    decodeCommandMessage();
    return;
  }
  bool isFrameStart = (receivedCharacter == COMMAND_FRAME_START);
  uint16_t lastStorablePosition = COMMAND_MESSAGE_LENGTH - 1;
  bool hasSpace = (commandFramePosition < lastStorablePosition);
  if (!isFrameStart && hasSpace) {
    commandMessageIn[commandFramePosition] = receivedCharacter;
    commandFramePosition = commandFramePosition + 1;
  }
}

// ==== HTTP server ====

// Writes a complete HTTP response with a plain-text body followed by a newline.
void sendHttpResponse(WiFiClient &client, const char *status, const char *body) {
  size_t bodyLength = strlen(body);
  size_t contentLength = bodyLength + HTTP_LINE_ENDING_LENGTH;
  client.print("HTTP/1.1 ");
  client.println(status);
  client.println("Content-Type: text/plain");
  client.print("Content-Length: ");
  client.println(contentLength);
  client.println("Connection: close");
  client.println();
  client.print(body);
  client.print(NEW_LINE);
  client.flush(); // wait for the response to leave before the connection closes
}

// Decodes the command in the request line and replies. Every request starts with a clean
// decoder and an empty reply, so a half-received frame or an old result never leaks into it.
// Only the request line is parsed: headers such as Referer may also contain '?'.
void handleHttpRequest(WiFiClient &client, uint8_t requestLength) {
  commandFrameReading = false;
  commandReplyOut[0] = NULL_TERMINATOR;
  httpReplyUsesBody = false;
  for (uint8_t position = 0; position < requestLength; position++) {
    char character = httpRequestBuffer[position];
    bool endOfRequestLine = (character == CARRIAGE_RETURN) || (character == NEW_LINE) || (character == NULL_TERMINATOR);
    if (endOfRequestLine) {
      break;
    }
    processCommandCharacter(character);
  }
  bool noValidCommand = (commandReplyOut[0] == NULL_TERMINATOR);
  if (httpReplyUsesBody) {
    sendHttpResponse(client, "200 OK", httpBodyBuffer);
  } else if (noValidCommand) {
    sendHttpResponse(client, "400 Bad Request", "ERR");
  } else {
    sendHttpResponse(client, "200 OK", commandReplyOut);
  }
}

// Reads the request headers into httpRequestBuffer until the blank line that ends them;
// characters beyond the buffer are dropped. Returns true when a complete request arrived,
// false when the client disconnected or stalled for HTTP_CLIENT_TIMEOUT_MS.
bool readHttpRequest(WiFiClient &client, uint8_t &requestLength) {
  requestLength = 0;
  bool lineIsBlank = true;
  uint32_t lastActivityMs = millis();
  while (client.connected()) {
    uint32_t msSinceActivity = millis() - lastActivityMs;
    bool timedOut = (msSinceActivity > HTTP_CLIENT_TIMEOUT_MS);
    if (timedOut) {
      return false;
    }
    if (!client.available()) {
      continue;
    }
    int receivedValue = client.read();
    char receivedCharacter = (char)receivedValue;
    lastActivityMs = millis();
    uint8_t lastStorablePosition = HTTP_REQUEST_BUFFER_SIZE - 1;
    bool bufferHasSpace = (requestLength < lastStorablePosition);
    if (bufferHasSpace) {
      httpRequestBuffer[requestLength] = receivedCharacter;
      requestLength = requestLength + 1;
    }
    // the headers end with a blank line (\r\n followed by another \r\n)
    bool isNewLine = (receivedCharacter == NEW_LINE);
    if (isNewLine && lineIsBlank) {
      return true;
    }
    if (isNewLine) {
      lineIsBlank = true;
    } else if (receivedCharacter != CARRIAGE_RETURN) {
      lineIsBlank = false;
    }
  }
  return false;
}

// Serves one waiting HTTP client, if any: reads its request, replies, and closes it.
void serviceHttpClient() {
  WiFiClient client = httpServer.accept();
  if (!client) {
    return;
  }
  client.setNoDelay(true); // disable Nagle's algorithm
  uint8_t requestLength = 0;
  bool requestComplete = readHttpRequest(client, requestLength);
  if (requestComplete) {
    handleHttpRequest(client, requestLength);
  }
  client.stop();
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
  httpServer.begin();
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
  saveSettingsWhenDue();
}
