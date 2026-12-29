// =====================================================================================
// TimeSync.h
// A clock for a Pico W sketch: the current date, time and time zone, set from the Automate
// server (GET /api/time) once Wi-Fi is up after boot and every 12 hours after.
//
// A sync that fails is tried again 15 minutes later; after 3 failures in a row the clock
// keeps running on what it has and the next round starts 12 hours later. A clock that has
// never been set is tried again every 15 minutes until it is, and until then
// clockIsValid() is false: anything that depends on the time checks it and stays off.
//
// Use, from the sketch:
//   setup():  beginTimeSync(automate_server, logMessage);
//   loop():   updateTimeSync(wifiConnected && !busy);
//   reading:  struct tm now;
//             if (readLocalTime(now)) { bool isNight = (now.tm_hour >= 22); }
// =====================================================================================

#ifndef TIME_SYNC_H
#define TIME_SYNC_H

#include <Arduino.h>
#include <time.h>

// a printf-style log function, such as the sketch's logMessage()
typedef void (*TimeSyncLogFunction)(const char *format, ...);

const uint8_t CLOCK_TEXT_SIZE = 40;           // "Tue 2026-12-29 14:03:11 UTC-05:00" plus terminator
const uint8_t TIME_SYNC_STATE_TEXT_SIZE = 80; // "in 43140 s, 0 failed in a row (last failure: none)" plus terminator

// ---- time sync ----
void beginTimeSync(const char *serverAddress, TimeSyncLogFunction logFunction);
void updateTimeSync(bool mayConnect);
bool requestTimeSyncNow();
void formatTimeSyncState(char *output, size_t outputSize);

// ---- clock ----
bool clockIsValid();
uint32_t clockEpochSeconds();
int32_t clockUtcOffsetAt(uint32_t epochSeconds);
bool readLocalTime(struct tm &localTime);
void formatClockText(char *output, size_t outputSize);
uint32_t clockSecondsSinceSync();

#endif // TIME_SYNC_H
