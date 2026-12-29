// =====================================================================================
// commands.cpp
// BathroomLight: the API commands: what each command number and value does. See commands.h.
// =====================================================================================
#include "commands.h"
#include "log.h"
#include "http.h"
#include "settings.h"
#include "daynight.h"
#include "lights.h"
#include "modes.h"
#include "radar.h"
#include "zones.h"
#include "status.h"
#include "timesync.h"

// ---- command numbers and values ----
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
const uint16_t COMMAND_SET_LED0_NIGHT_RANGE = 21; // LED0, value: night trigger distance in cm
const uint16_t COMMAND_SET_LED1_NIGHT_RANGE = 22; // LED1, value: night trigger distance in cm
const uint16_t COMMAND_SET_NIGHT_START = 23;    // value: when the night starts, as a clock value (2200 = 22:00)
const uint16_t COMMAND_SET_NIGHT_END = 24;      // value: when the night ends, as a clock value (700 = 07:00)
const uint16_t COMMAND_SET_DAY_NIGHT_MODE = 25; // value: day and night mode below

// LED0 light actions (value of COMMAND_LIGHT)
const uint16_t LIGHT_ACTION_FADE_OFF = 0;
const uint16_t LIGHT_ACTION_FADE_ON = 1;
const uint16_t LIGHT_ACTION_READ_LEVEL = 2;
const uint16_t LIGHT_ACTION_READ_TARGET_STATE = 3;
const uint16_t LIGHT_ACTION_READ_ON_STATE = 4;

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

// other command values
const uint16_t READ_ALL_SETTINGS = 0;
const uint16_t READ_DAY_NIGHT_SETTINGS = 1; // value of COMMAND_READ_SETTINGS: every day and night setting
const uint16_t RADAR_STATUS_WITH_READ_BACK = 1;
const uint16_t RESET_SETTINGS_CONFIRM = 1;

// which of an LED's two trigger distances a command sets
enum RangePeriod {
  RANGE_PERIOD_DAY,   // used during the day, and at all hours while day and night mode is off
  RANGE_PERIOD_NIGHT  // used during the night while day and night mode is on
};

// ==== replies ====

// Sets a time of day, held in minutes since midnight, as the reply, as a clock value: 1350
// replies 2230.
static void replyWithClockValue(uint16_t minuteOfDay) {
  uint16_t clockValue = minuteToClockValue(minuteOfDay);
  int16_t replyValue = (int16_t)clockValue;
  replyWithNumber(replyValue);
}

// ==== commands ====

// Replies with both LEDs' on states as "<LED0>~<LED1>": 1 while on or fading on, 0 while off
// or fading off. "1~0" = LED0 on, LED1 off.
static void replyWithLedStates() {
  int16_t led0State = ledOnState(LED0);
  int16_t led1State = ledOnState(LED1);
  snprintf(commandReplyOut, sizeof(commandReplyOut), "%d~%d", led0State, led1State);
}

// Empties an occupied zone for an off command in motion activated mode (clearZone), so the
// next motion within the LED's trigger distance turns it on again.
static void clearZoneByCommand(uint8_t led) {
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
static void changeLedLightMode(uint8_t led, uint8_t newMode) {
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
static void turnLedOffByCommand(uint8_t led) {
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
static void turnLedOnByCommand(uint8_t led) {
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
static void replyWithBrightness() {
  bool led0OnOrFadingOn = ledIsOnOrFadingOn(LED0);
  int16_t brightness = settings.led0OnLevel;
  if (led0OnOrFadingOn) {
    brightness = led0SettledLevel();
  }
  replyWithNumber(brightness);
}

// LED0 controls (command 2): fade off, fade on, read the brightness, read the sensor's target
// state, read whether LED0 is on. The fades reply with the level LED0 ends at.
static void runLightCommand(uint16_t action) {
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
static void runLed1Command(uint16_t action) {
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
static void runAllLedsCommand(uint16_t action) {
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
static void setPwmLED0Directly(uint16_t requestedLevel) {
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
static void completeSettingChange(const char *settingName, uint16_t newValue, const char *unit) {
  markSettingsChanged();
  logMessage("http: %s set to %u%s", settingName, newValue, unit);
  int16_t replyValue = (int16_t)newValue;
  replyWithNumber(replyValue);
}

// As completeSettingChange, for one LED's setting, logged as "LED1 offDelay".
static void completeLedSettingChange(uint8_t led, const char *settingName, uint16_t newValue, const char *unit) {
  char ledSettingName[LOG_TEXT_LENGTH];
  snprintf(ledSettingName, sizeof(ledSettingName), "%s %s", LED_NAMES[led], settingName);
  completeSettingChange(ledSettingName, newValue, unit);
}

// Sets one of an LED's two trigger distances, 1-490 cm: its day distance (command 5 for LED0,
// 15 for LED1), used at all hours while day and night mode is off, or its night distance
// (command 21 for LED0, 22 for LED1). When the change moves the farther of the two distances in
// effect, the sensor gets the new detect range. Invalid values leave the reply empty, which
// returns 400 ERR. setLedTriggerRange(LED1, RANGE_PERIOD_NIGHT, 20)
static void setLedTriggerRange(uint8_t led, RangePeriod period, uint16_t requestedCm) {
  bool valid = triggerRangeValid(requestedCm);
  if (!valid) {
    return;
  }
  uint16_t previousSensorRangeCm = calculateSensorRangeCm();
  const char *settingName = "triggerRange";
  if (period == RANGE_PERIOD_NIGHT) {
    settings.nightTriggerRangeCm[led] = requestedCm;
    settingName = "nightTriggerRange";
  } else {
    settings.triggerRangeCm[led] = requestedCm;
  }
  uint16_t newSensorRangeCm = calculateSensorRangeCm();
  bool sensorRangeChanged = (newSensorRangeCm != previousSensorRangeCm);
  if (sensorRangeChanged) {
    updateRadarRange();
  }
  completeLedSettingChange(led, settingName, requestedCm, "cm");
}

// Sets when the night starts (command 23) or ends (command 24), as a clock value: 2230 is
// 22:30, 700 is 07:00. The distances the new times call for take effect at once. A value that
// names no time of day is rejected (400 ERR). setNightTime(COMMAND_SET_NIGHT_START, 2230)
static void setNightTime(uint16_t command, uint16_t clockValue) {
  uint16_t minuteOfDay = 0;
  bool valid = clockValueToMinute(clockValue, minuteOfDay);
  if (!valid) {
    return;
  }
  const char *settingName = "nightStart";
  if (command == COMMAND_SET_NIGHT_END) {
    settings.nightEndMinute = minuteOfDay;
    settingName = "nightEnd";
  } else {
    settings.nightStartMinute = minuteOfDay;
  }
  completeSettingChange(settingName, clockValue, "");
  applyDayNightPeriod();
}

// Sets day and night mode (command 25): 0 = off, every LED goes by its day trigger distance at
// all hours; 1 = on, every LED goes by its night distance during the night. The distances the
// mode calls for take effect at once. Other values are rejected (400 ERR).
static void setDayNightMode(uint16_t requestedMode) {
  bool valid = (requestedMode <= DAY_NIGHT_MODE_ON);
  if (!valid) {
    return;
  }
  settings.dayNightMode = (uint8_t)requestedMode;
  completeSettingChange("dayNightMode", settings.dayNightMode, "");
  applyDayNightPeriod();
}

// Sets an LED's off delay in seconds (command 7 for LED0, 16 for LED1): 1-9999 s. An occupied
// zone uses the new delay straight away.
static void setLedOffDelay(uint8_t led, uint16_t requestedSeconds) {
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
static void setLed0FadeTime(uint16_t requestedTime) {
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
static void setLedLightMode(uint8_t led, uint16_t requestedMode) {
  bool valid = (requestedMode <= LIGHT_MODE_ALWAYS_ON);
  if (!valid) {
    return;
  }
  changeLedLightMode(led, (uint8_t)requestedMode);
  completeLedSettingChange(led, "lightMode", settings.lightMode[led], "");
}

// Reads settings (command 8): 0 replies
// "LED0 range~LED0 delay~LED0 mode~LED1 range~LED1 delay~LED1 mode~LED0 fade time"
// ("150~30~1~30~15~1~3"), 1 replies the day and night settings,
// "mode~night start~night end~LED0 night range~LED1 night range~night ranges in effect"
// ("1~2200~700~60~20~0", the times as clock values and the last 1 while the night distances
// are the ones in effect), and a setting's command number (5, 7, 13, 15, 16, 17, 19 or 21-25)
// replies with that setting. Unknown selectors leave the reply empty (400 ERR).
static void replyWithSettings(uint16_t selector) {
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
    case READ_DAY_NIGHT_SETTINGS: {
      unsigned int nightStartValue = minuteToClockValue(settings.nightStartMinute);
      unsigned int nightEndValue = minuteToClockValue(settings.nightEndMinute);
      unsigned int nightInEffect = 0;
      if (nightRangesActive) {
        nightInEffect = 1;
      }
      snprintf(commandReplyOut, sizeof(commandReplyOut), "%u~%u~%u~%u~%u~%u",
               settings.dayNightMode, nightStartValue, nightEndValue,
               settings.nightTriggerRangeCm[LED0], settings.nightTriggerRangeCm[LED1], nightInEffect);
      break;
    }
    case COMMAND_SET_LED0_NIGHT_RANGE:
      replyWithNumber(settings.nightTriggerRangeCm[LED0]);
      break;
    case COMMAND_SET_LED1_NIGHT_RANGE:
      replyWithNumber(settings.nightTriggerRangeCm[LED1]);
      break;
    case COMMAND_SET_NIGHT_START:
      replyWithClockValue(settings.nightStartMinute);
      break;
    case COMMAND_SET_NIGHT_END:
      replyWithClockValue(settings.nightEndMinute);
      break;
    case COMMAND_SET_DAY_NIGHT_MODE:
      replyWithNumber(settings.dayNightMode);
      break;
    default:
      break;
  }
}

// Resets every setting to its default (command 12, value 1 to confirm; anything else is
// rejected with 400 ERR). The sensor gets the default detect range and each LED follows its
// default light mode straight away, the reset is saved to EEPROM like any other change, and the
// reply lists the restored settings.
static void resetSettingsToDefaults(uint16_t confirmation) {
  bool confirmed = (confirmation == RESET_SETTINGS_CONFIRM);
  if (!confirmed) {
    return;
  }
  uint8_t previousLightModes[LED_COUNT];
  for (uint8_t led = 0; led < LED_COUNT; led++) {
    previousLightModes[led] = settings.lightMode[led];
  }
  applyDefaultSettings(settings);
  nightRangesActive = false; // day and night mode is off by default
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
static void runRadarStatusCommand(uint16_t mode) {
  bool validMode = (mode <= RADAR_STATUS_WITH_READ_BACK);
  if (!validMode) {
    return;
  }
  bool readSensorConfiguration = (mode == RADAR_STATUS_WITH_READ_BACK);
  writeRadarStatus(readSensorConfiguration);
}

// Time (command 20, the clock in timesync.h): 0 replies "<set>~<epoch>~<UTC offset>", as
// "1~1798570991~-18000" (the epoch in seconds since 1970 UTC, the offset in seconds, local time
// being their sum), or "0~0~0" while the clock is not set; 1 asks the server for the time now
// and replies 1 when the attempt was started, 0 when it was not (one is running, or Wi-Fi is
// down). Others are invalid.
static void runTimeCommand(uint16_t action) {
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
      setLedTriggerRange(LED0, RANGE_PERIOD_DAY, value);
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
      setLedTriggerRange(LED1, RANGE_PERIOD_DAY, value);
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
    case COMMAND_SET_LED0_NIGHT_RANGE:
      setLedTriggerRange(LED0, RANGE_PERIOD_NIGHT, value);
      break;
    case COMMAND_SET_LED1_NIGHT_RANGE:
      setLedTriggerRange(LED1, RANGE_PERIOD_NIGHT, value);
      break;
    case COMMAND_SET_NIGHT_START:
    case COMMAND_SET_NIGHT_END:
      setNightTime(command, value);
      break;
    case COMMAND_SET_DAY_NIGHT_MODE:
      setDayNightMode(value);
      break;
    default:
      replyWithNumber(0);
      break;
  }
}
