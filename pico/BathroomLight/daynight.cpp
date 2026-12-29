// =====================================================================================
// daynight.cpp
// BathroomLight: day and night mode, which picks each LED's trigger distance by the time of day.
// See daynight.h.
// =====================================================================================
#include "daynight.h"
#include "log.h"
#include "settings.h"
#include "radar.h"
#include "zones.h"
#include "timesync.h"

// ---- the trigger distances in effect ----
// true while the night trigger distances are the ones in effect: day and night mode is on, the
// clock is set and it is night (see applyDayNightPeriod)
bool nightRangesActive = false;

// ==== day and night trigger distances ====

// Returns true when a time of day, in minutes since midnight, falls within the night: from its
// start up to, not including, its end. A night whose end is before its start runs past
// midnight (22:00-07:00: 23:30 and 06:59 are night, 07:00 is not), and one that starts and ends
// at the same minute has no length, so it is never night.
static bool minuteIsAtNight(uint16_t minuteOfDay, uint16_t nightStartMinute, uint16_t nightEndMinute) {
  bool atOrAfterStart = (minuteOfDay >= nightStartMinute);
  bool beforeEnd = (minuteOfDay < nightEndMinute);
  bool nightWithinOneDay = (nightStartMinute < nightEndMinute);
  if (nightWithinOneDay) {
    return atOrAfterStart && beforeEnd;
  }
  bool nightRunsPastMidnight = (nightStartMinute > nightEndMinute);
  if (nightRunsPastMidnight) {
    return atOrAfterStart || beforeEnd;
  }
  return false;
}

// Returns true when the night trigger distances should be in effect now: day and night mode is
// on, the clock is set and the local time is within the night. While the clock has never been
// set there is no time to go by, so day and night mode acts as off.
static bool nightRangesWanted() {
  bool dayNightOn = (settings.dayNightMode == DAY_NIGHT_MODE_ON);
  if (!dayNightOn) {
    return false;
  }
  struct tm localTime;
  bool timeKnown = readLocalTime(localTime);
  if (!timeKnown) {
    return false;
  }
  uint16_t hoursInMinutes = (uint16_t)localTime.tm_hour * MINUTES_PER_HOUR;
  uint16_t minuteOfDay = hoursInMinutes + (uint16_t)localTime.tm_min;
  return minuteIsAtNight(minuteOfDay, settings.nightStartMinute, settings.nightEndMinute);
}

// Returns the trigger distance an LED goes by now: its night distance while the night distances
// are in effect (nightRangesActive), otherwise its day distance.
uint16_t activeTriggerRangeCm(uint8_t led) {
  if (nightRangesActive) {
    return settings.nightTriggerRangeCm[led];
  }
  return settings.triggerRangeCm[led];
}

// ==== day and night period ====

// Puts the trigger distances the time calls for in effect: the night distances when
// nightRangesWanted(), otherwise the day distances. A change is logged and, when it moves the
// farther of the two distances, sent to the sensor as its new detect range. Called after any
// day and night setting changes, and once a second from the superloop.
void applyDayNightPeriod() {
  bool nightWanted = nightRangesWanted();
  bool periodChanged = (nightWanted != nightRangesActive);
  if (!periodChanged) {
    return;
  }
  uint16_t previousSensorRangeCm = calculateSensorRangeCm();
  nightRangesActive = nightWanted;
  uint16_t newSensorRangeCm = calculateSensorRangeCm();
  bool sensorRangeChanged = (newSensorRangeCm != previousSensorRangeCm);
  if (sensorRangeChanged) {
    updateRadarRange();
  }
  const char *periodName = "day";
  if (nightRangesActive) {
    periodName = "night";
  }
  uint16_t led0RangeCm = activeTriggerRangeCm(LED0);
  uint16_t led1RangeCm = activeTriggerRangeCm(LED1);
  logMessage("%s distances in effect: LED0 %ucm, LED1 %ucm", periodName, led0RangeCm, led1RangeCm);
}
