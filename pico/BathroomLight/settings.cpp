// =====================================================================================
// settings.cpp
// BathroomLight: the settings, their defaults and limits, and their EEPROM storage. See
// settings.h.
// =====================================================================================
#include <EEPROM.h>

#include "settings.h"
#include "log.h"

// ---- defaults, limits and storage ----
// per LED, indexed by LED number: LED0 lights the room from about 5 ft, LED1 from about 12 in
const uint16_t TRIGGER_RANGE_DEFAULT_CM[LED_COUNT] = { 150, 30 };
const uint16_t OFF_DELAY_DEFAULT_S[LED_COUNT] = { 30, 15 };  // LED turns off after no detection in its zone for this long
const uint8_t LIGHT_MODE_DEFAULT[LED_COUNT] = { LIGHT_MODE_MOTION, LIGHT_MODE_MOTION };
// day and night: until a night trigger distance is set it is the same as the day's
const uint16_t NIGHT_TRIGGER_RANGE_DEFAULT_CM[LED_COUNT] = { 150, 30 };
const uint8_t DAY_NIGHT_MODE_DEFAULT = DAY_NIGHT_MODE_OFF;
const uint16_t MINUTES_PER_DAY = 1440;
const uint16_t NIGHT_START_DEFAULT_MINUTE = 1320;  // 22:00, in minutes since midnight
const uint16_t NIGHT_END_DEFAULT_MINUTE = 420;     // 07:00
const uint16_t CLOCK_VALUE_HOUR_SCALE = 100;       // a clock value is hours x 100 + minutes: 2230 is 22:30
const uint16_t TRIGGER_RANGE_MIN_CM = 1;          // shortest trigger distance accepted
const uint16_t RADAR_RANGE_LIMIT_CM = 490;        // farthest the sensor sees with 20 cm gates, the longest trigger distance
const uint16_t OFF_DELAY_MIN_S = 1;               // shortest off delay accepted
const uint16_t OFF_DELAY_MAX_S = 9999;            // longest off delay accepted
const uint8_t LED0_ON_LEVEL_DEFAULT = 255;         // LED0 comes on at full brightness
const uint8_t LED0_ON_LEVEL_MIN = 1;               // an on level of 0 would never light LED0
const uint8_t LED0_FADE_TIME_DEFAULT = 3;          // about 3 s from off to full
const uint16_t SETTINGS_EEPROM_SIZE = 256;         // emulated EEPROM size in bytes
const uint16_t SETTINGS_EEPROM_ADDRESS = 0;
const uint8_t EEPROM_ERASED_BYTE = 0xFF;           // value every byte is wiped to
const uint16_t SETTINGS_MAGIC = 0xB1A7;            // marks a stored settings block
// compile date and time of this file: each time it is compiled the stamp is different, so its
// firmware ID differs from the one stored with settings saved by any earlier build. The
// Arduino IDE compiles this file again only when it or a header it includes has changed, or
// when it builds the whole sketch afresh, so an upload that changes only other files keeps
// the settings. Keep the includes above to common.h, settings.h and log.h for that reason.
const char FIRMWARE_BUILD_STAMP[] = __DATE__ " " __TIME__;
const uint32_t FNV_OFFSET_BASIS = 2166136261u;     // 32-bit FNV-1a hash constants
const uint32_t FNV_PRIME = 16777619u;
Settings settings;       // live settings
static Settings savedSettings;  // copy of what is stored in EEPROM
bool settingsSavePending = false; // true while a change is waiting to be written
uint32_t settingsLastSaveMs = 0;  // time of the last EEPROM write (boot counts as one)

// ==== clock values ====

// Converts a clock value, hours and minutes written as one number (2230 is 22:30, 700 is 07:00,
// 5 is 00:05), to minutes since midnight. Returns false, leaving minuteOfDay alone, when it
// names no time of day (2400, 1275).
bool clockValueToMinute(uint16_t clockValue, uint16_t &minuteOfDay) {
  uint16_t hours = clockValue / CLOCK_VALUE_HOUR_SCALE;
  uint16_t minutes = clockValue % CLOCK_VALUE_HOUR_SCALE;
  bool hoursValid = (hours < HOURS_PER_DAY);
  bool minutesValid = (minutes < MINUTES_PER_HOUR);
  if (!hoursValid || !minutesValid) {
    return false;
  }
  uint16_t hoursInMinutes = hours * MINUTES_PER_HOUR;
  minuteOfDay = hoursInMinutes + minutes;
  return true;
}

// Converts minutes since midnight to a clock value: 1350 gives 2230 (22:30).
uint16_t minuteToClockValue(uint16_t minuteOfDay) {
  uint16_t hours = minuteOfDay / MINUTES_PER_HOUR;
  uint16_t minutes = minuteOfDay % MINUTES_PER_HOUR;
  uint16_t hoursScaled = hours * CLOCK_VALUE_HOUR_SCALE;
  return hoursScaled + minutes;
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
static uint16_t calculateSettingsChecksum(const Settings &candidate) {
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
static bool settingValuesInRange(const Settings &candidate) {
  bool fadeTimeAtLeastMinimum = (candidate.led0FadeTime >= LED0_FADE_TIME_MIN);
  bool fadeTimeWithinLimit = (candidate.led0FadeTime <= LED0_FADE_TIME_MAX);
  bool valuesInRange = fadeTimeAtLeastMinimum && fadeTimeWithinLimit;
  for (uint8_t led = 0; led < LED_COUNT; led++) {
    bool rangeValid = triggerRangeValid(candidate.triggerRangeCm[led]);
    bool delayValid = offDelayValid(candidate.offDelaySeconds[led]);
    bool nightRangeValid = triggerRangeValid(candidate.nightTriggerRangeCm[led]);
    bool lightModeKnown = (candidate.lightMode[led] <= LIGHT_MODE_ALWAYS_ON);
    bool ledSettingsValid = rangeValid && nightRangeValid && delayValid && lightModeKnown;
    valuesInRange = valuesInRange && ledSettingsValid;
  }
  bool onLevelValid = (candidate.led0OnLevel >= LED0_ON_LEVEL_MIN);
  valuesInRange = valuesInRange && onLevelValid;
  bool nightStartValid = (candidate.nightStartMinute < MINUTES_PER_DAY);
  bool nightEndValid = (candidate.nightEndMinute < MINUTES_PER_DAY);
  bool dayNightModeKnown = (candidate.dayNightMode <= DAY_NIGHT_MODE_ON);
  bool dayNightValid = nightStartValid && nightEndValid && dayNightModeKnown;
  valuesInRange = valuesInRange && dayNightValid;
  return valuesInRange;
}

// Returns the ID of this firmware build: a 32-bit FNV-1a hash of its compile date and time.
static uint32_t calculateFirmwareId() {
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
static bool settingsAreValid(const Settings &candidate) {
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
    target.nightTriggerRangeCm[led] = NIGHT_TRIGGER_RANGE_DEFAULT_CM[led];
  }
  target.nightStartMinute = NIGHT_START_DEFAULT_MINUTE;
  target.nightEndMinute = NIGHT_END_DEFAULT_MINUTE;
  target.dayNightMode = DAY_NIGHT_MODE_DEFAULT;
  memset(target.unusedBytes, 0, sizeof(target.unusedBytes));
  target.checksum = calculateSettingsChecksum(target);
}

// Erases every byte of the emulated EEPROM and stores the live settings in it, so nothing saved
// by another firmware build survives. Returns true when the flash write succeeded.
static bool wipeSettingsStorage() {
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
    uint16_t nightStartValue = minuteToClockValue(settings.nightStartMinute);
    uint16_t nightEndValue = minuteToClockValue(settings.nightEndMinute);
    logMessage("restored day/night mode %u, night %u-%u, LED0 %ucm, LED1 %ucm", settings.dayNightMode,
               nightStartValue, nightEndValue, settings.nightTriggerRangeCm[LED0], settings.nightTriggerRangeCm[LED1]);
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
