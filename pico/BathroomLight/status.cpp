// =====================================================================================
// status.cpp
// BathroomLight: the status reply (command 10). See status.h.
// =====================================================================================
#include "status.h"
#include "http.h"
#include "settings.h"
#include "daynight.h"
#include "lights.h"
#include "modes.h"
#include "radar.h"
#include "zones.h"
#include "timesync.h"

// ---- status text ----
const uint8_t STATUS_LABEL_SIZE = 22; // a status line's label, padded to 21 characters, plus terminator

// ==== status reply ====

// Appends an LED's zone, with a countdown to vacant while it is occupied: "vacant (on within
// 30 cm)", or "occupied (held within 150 cm), last detection 2s ago, vacant in 13s".
static void appendZoneStatus(uint32_t nowMs, uint8_t led) {
  char label[STATUS_LABEL_SIZE];
  snprintf(label, sizeof(label), "%s zone:", LED_NAMES[led]);
  uint16_t zoneRangeCm = activeTriggerRangeCm(led);
  uint16_t holdRangeCm = calculateZoneHoldRangeCm();
  if (!zoneOccupied[led]) {
    appendBodyField(label, "vacant (on within %u cm)\n", zoneRangeCm);
    return;
  }
  uint32_t msSinceDetection = nowMs - zoneLastDetectionMs;
  uint32_t zoneHoldMs = calculateZoneHoldMs();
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
static void appendOccupancyStatus(uint32_t nowMs) {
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

// Appends one LED's stored settings on one line: light mode and its day and night trigger distances.
static void appendLedSettingsStatus(uint8_t led) {
  char label[STATUS_LABEL_SIZE];
  snprintf(label, sizeof(label), "  %s:", LED_NAMES[led]);
  uint8_t lightMode = settings.lightMode[led];
  const char *modeName = lightModeName(lightMode);
  appendBodyField(label, "mode %u (%s), within %u cm (night %u cm)\n", lightMode, modeName,
                  settings.triggerRangeCm[led], settings.nightTriggerRangeCm[led]);
}

// Appends day and night mode on one line: whether it is on, the night's start and end, and
// which trigger distances are in effect: "on, night 22:00-07:00, night distances in effect".
static void appendDayNightStatus() {
  const char *modeName = "off";
  if (settings.dayNightMode == DAY_NIGHT_MODE_ON) {
    modeName = "on";
  }
  uint16_t startHour = settings.nightStartMinute / MINUTES_PER_HOUR;
  uint16_t startMinute = settings.nightStartMinute % MINUTES_PER_HOUR;
  uint16_t endHour = settings.nightEndMinute / MINUTES_PER_HOUR;
  uint16_t endMinute = settings.nightEndMinute % MINUTES_PER_HOUR;
  const char *distancesNote = "day distances in effect";
  bool waitingForClock = (settings.dayNightMode == DAY_NIGHT_MODE_ON) && !clockIsValid();
  if (nightRangesActive) {
    distancesNote = "night distances in effect";
  } else if (waitingForClock) {
    distancesNote = "clock not set, day distances in effect";
  }
  appendBodyField("  day/night:", "%s, night %02u:%02u-%02u:%02u, %s\n",
                  modeName, startHour, startMinute, endHour, endMinute, distancesNote);
}

// Appends the stored settings and whether an EEPROM write is pending.
static void appendSettingsStatus(uint32_t nowMs) {
  appendBody("settings:\n");
  appendLedSettingsStatus(LED0);
  uint32_t fullFadeTenths = led0FullFadeTenths(settings.led0FadeTime);
  uint32_t fullFadeWholeSeconds = fullFadeTenths / TENTHS_PER_SECOND;
  uint32_t fullFadeRemainderTenths = fullFadeTenths % TENTHS_PER_SECOND;
  appendBodyField("  LED0 fade:", "time %u, %lu.%lu s from off to full\n", settings.led0FadeTime,
                  (unsigned long)fullFadeWholeSeconds, (unsigned long)fullFadeRemainderTenths);
  appendLedSettingsStatus(LED1);
  appendBodyField("  off delay:", "%u s, both LEDs\n", settings.offDelaySeconds);
  appendDayNightStatus();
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

// Appends the clock (timesync.h): the local date and time (or that it is not set), how long
// ago it was last synced, and when the server is asked next.
static void appendClockStatus() {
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
