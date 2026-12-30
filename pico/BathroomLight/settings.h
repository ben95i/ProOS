// =====================================================================================
// settings.h
// BathroomLight: the persistent settings: the live copy (settings), their limits and defaults,
// and their storage in emulated EEPROM, written at most every 7 minutes. After changing a
// setting call markSettingsChanged().
//
// Settings are kept only for the firmware build that saved them: settings.cpp holds its own
// compile date and time, and a block saved under another stamp is wiped. So the settings go
// back to the defaults when settings.cpp is compiled again (it, this file, common.h or log.h
// changed, or the whole sketch was built afresh) and are kept when only other files changed.
// =====================================================================================
#pragma once

#include "common.h"

// ---- persistent settings ----
const uint8_t LED0_FADE_TIME_MIN = 1;              // the shortest fade time setting
const uint8_t LED0_FADE_TIME_MAX = 5;              // the longest fade time setting
const uint32_t SETTINGS_SAVE_INTERVAL_MS = 420000; // minimum time between EEPROM writes, 7 minutes
struct Settings {
  uint32_t firmwareId;                 // ID of the firmware build that saved this block
  uint16_t magic;
  uint8_t led0FadeTime;                // 1-5, how long LED0's fades take, shortest to longest (LED0_FADE_STEP_MS)
  uint8_t lightMode[LED_COUNT];        // LIGHT_MODE_ALWAYS_OFF / LIGHT_MODE_MOTION / LIGHT_MODE_ALWAYS_ON
  uint8_t led0OnLevel;                 // 1-255, the level motion and always on fade LED0 in to
  uint16_t triggerRangeCm[LED_COUNT];  // detections up to this distance turn the LED on
  uint16_t offDelaySeconds;            // time without a detection before an occupied zone empties, for both LEDs
  uint16_t nightTriggerRangeCm[LED_COUNT]; // the trigger distance during the night, in day and night mode
  uint16_t nightStartMinute;           // when the night starts, in minutes since midnight (0-1439)
  uint16_t nightEndMinute;             // when it ends; before the start when the night runs past midnight
  uint8_t dayNightMode;                // DAY_NIGHT_MODE_OFF / DAY_NIGHT_MODE_ON
  uint8_t unusedBytes[1];              // always 0: fills the block so it has no padding bytes
  uint16_t checksum;
};
// the checksum, the stored-copy comparison and the EEPROM image all treat Settings as raw
// bytes, so it must not contain padding bytes (their contents are undefined)
static_assert(sizeof(Settings) == 28, "Settings must not contain padding bytes");
extern Settings settings;           // live settings
extern bool settingsSavePending;    // true while a change is waiting to be written
extern uint32_t settingsLastSaveMs; // time of the last EEPROM write (boot counts as one)

// ---- clock values: hours x 100 + minutes, 2230 is 22:30 ----
bool clockValueToMinute(uint16_t clockValue, uint16_t &minuteOfDay);
uint16_t minuteToClockValue(uint16_t minuteOfDay);

// ---- limits and defaults ----
bool triggerRangeValid(uint16_t rangeCm);
bool offDelayValid(uint16_t delaySeconds);
void applyDefaultSettings(Settings &target);

// ---- EEPROM ----
void loadSettings();
void markSettingsChanged();
void saveSettingsWhenDue();

// ---- checksum helper, also used for the sensor's report frames ----
uint16_t sumBytes(const uint8_t *bytes, size_t length);
