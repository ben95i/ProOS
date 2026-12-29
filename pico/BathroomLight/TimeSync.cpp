// =====================================================================================
// TimeSync.cpp
// The clock and its time sync (see TimeSync.h): the Pico's date, time and time zone, set
// from the Automate server (the address given to beginTimeSync()), which answers
// GET /api/time with one line of JSON:
//   {"epoch":1798570991,"ms":412,"offset":-18000,"zone":"America/New_York",
//    "nextChange":1805007600,"nextOffset":-14400}
// epoch is seconds since 1970 UTC, ms the milliseconds past it, offset what local time is ahead
// of UTC by in seconds, and nextChange the epoch from which nextOffset replaces it (daylight
// saving starting or ending; 0 for no change ahead). Between syncs the clock runs on the
// Pico's own microsecond timer.
// It is asked once Wi-Fi is up after boot, then every TIME_SYNC_INTERVAL_MS. A failed sync is
// tried again TIME_SYNC_RETRY_INTERVAL_MS later; after TIME_SYNC_ATTEMPTS failures in a row
// the clock keeps running on what it has and the next round starts TIME_SYNC_INTERVAL_MS
// later. A clock that has never been set (clockIsValid() false) is tried again every
// TIME_SYNC_RETRY_INTERVAL_MS until it is.
//
// Layout: constants and state first, then every function before the functions that call it.
// What only this file uses is static.
// =====================================================================================

#include <Arduino.h>
#include <WiFi.h>
#include <time.h>
#include "TimeSync.h"

// ---- settings ----
const uint16_t TIME_SERVER_PORT = 80;
const char TIME_SERVER_PATH[] = "/api/time";
const uint32_t TIME_SYNC_INTERVAL_MS = 43200000;       // 12 hours between syncs
const uint32_t TIME_SYNC_RETRY_INTERVAL_MS = 900000;   // 15 minutes between a failed sync and the next attempt
const uint8_t TIME_SYNC_ATTEMPTS = 3;                  // failed attempts in a row before a round is given up
const uint16_t TIME_SERVER_CONNECT_TIMEOUT_MS = 1000;  // the superloop waits at most this long for the connection
const uint16_t TIME_REPLY_TIMEOUT_MS = 3000;           // from the request being sent to the whole reply
const uint16_t TIME_REPLY_BUFFER_SIZE = 2048;          // the reply's headers and its one line of JSON
const uint32_t CLOCK_EPOCH_MIN = 1767225600;           // 2026-01-01 00:00:00 UTC, an earlier time is refused
const int32_t UTC_OFFSET_LIMIT_S = 50400;              // 14 hours, the farthest a time zone is from UTC
const uint32_t US_PER_MS = 1000;
const uint32_t MS_PER_SECOND = 1000;
const uint32_t SECONDS_PER_MINUTE = 60;
const uint32_t MINUTES_PER_HOUR = 60;
const char NULL_TERMINATOR = '\0';
const uint8_t REPLY_NAME_TEXT_SIZE = 32;               // a JSON name in quotes with its colon, plus terminator
const uint16_t TM_YEAR_BASE = 1900;                    // struct tm counts years from 1900
const uint8_t TM_MONTH_BASE = 1;                       // and months from 0
const uint8_t HTTP_STATUS_CODE_POSITION = 8;           // " 200" follows "HTTP/1.1"
const char *const WEEKDAY_NAMES[] = { "Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat" };
const uint8_t WEEKDAY_NAME_COUNT = sizeof(WEEKDAY_NAMES) / sizeof(WEEKDAY_NAMES[0]);
// what the server's answer holds, once read and checked
struct TimeReply {
  uint32_t epochSeconds;        // seconds since 1970-01-01 00:00:00 UTC
  uint16_t milliseconds;        // 0-999 past that second
  int32_t utcOffsetSeconds;     // local time minus UTC
  uint32_t offsetChangeEpoch;   // from this epoch on nextUtcOffsetSeconds applies, 0 = no change ahead
  int32_t nextUtcOffsetSeconds;
};
enum TimeSyncPhase {
  TIME_SYNC_WAITING,  // until the next attempt is due
  TIME_SYNC_READING   // request sent, the reply is being read
};

// ---- state ----
static const char *timeServerAddress = "";    // the server's address, from beginTimeSync()
static TimeSyncLogFunction timeSyncLog = nullptr; // the log the module writes to, from beginTimeSync()
static bool clockValid = false;               // true once the clock has been set; never goes back to false
static uint64_t clockSyncEpochMs = 0;         // the time the last sync gave, in ms since 1970 UTC
static uint64_t clockSyncUptimeUs = 0;        // time_us_64() when it was given
static int32_t clockUtcOffsetSeconds = 0;
static uint32_t clockOffsetChangeEpoch = 0;
static int32_t clockNextUtcOffsetSeconds = 0;
static WiFiClient timeClient;
static TimeSyncPhase timeSyncPhase = TIME_SYNC_WAITING;
static uint32_t timeSyncWaitStartMs = 0;      // when the wait for the next attempt began
static uint32_t timeSyncWaitMs = 0;           // how long that wait is: 0 at boot, so the first sync is due at once
static uint16_t timeSyncFailedAttempts = 0;   // failed attempts in a row
static uint32_t timeSyncRequestMs = 0;        // when the running attempt's request was sent
static const char *timeSyncLastFailure = "none"; // why the last failed attempt failed
static char timeReplyBuffer[TIME_REPLY_BUFFER_SIZE];
static uint16_t timeReplyLength = 0;

// ==== clock and time sync ====

// Returns true once the clock has been set from the server. Until then there is no date or
// time, and anything that depends on the time must stay off: if (!clockIsValid()) { return; }
bool clockIsValid() {
  return clockValid;
}

// Returns the time now in milliseconds since 1970-01-01 00:00:00 UTC: the time of the last sync
// plus what the Pico's microsecond timer has counted since. Only meaningful while clockIsValid().
static uint64_t clockEpochMs() {
  uint64_t uptimeUs = time_us_64();
  uint64_t usSinceSync = uptimeUs - clockSyncUptimeUs;
  uint64_t msSinceSync = usSinceSync / US_PER_MS;
  return clockSyncEpochMs + msSinceSync;
}

// Returns the time now in whole seconds since 1970 UTC, or 0 while the clock is not set.
uint32_t clockEpochSeconds() {
  if (!clockValid) {
    return 0;
  }
  uint64_t epochMs = clockEpochMs();
  uint64_t epochSeconds = epochMs / MS_PER_SECOND;
  return (uint32_t)epochSeconds;
}

// Returns what local time is ahead of UTC by at an epoch, in seconds: the offset of the last
// sync, or the one that replaces it once the epoch has reached the change the server announced
// (daylight saving starting or ending). -18000 is UTC-05:00.
int32_t clockUtcOffsetAt(uint32_t epochSeconds) {
  bool changeAnnounced = (clockOffsetChangeEpoch != 0);
  bool changeReached = (epochSeconds >= clockOffsetChangeEpoch);
  if (changeAnnounced && changeReached) {
    return clockNextUtcOffsetSeconds;
  }
  return clockUtcOffsetSeconds;
}

// Fills localTime with the local date and time now and returns true, or returns false while
// the clock is not set. tm_year counts from 1900, tm_mon from 0, tm_wday from Sunday = 0.
//   struct tm now;
//   if (readLocalTime(now)) { bool isNight = (now.tm_hour >= 22); }
bool readLocalTime(struct tm &localTime) {
  if (!clockValid) {
    return false;
  }
  uint32_t epochSeconds = clockEpochSeconds();
  int32_t utcOffsetSeconds = clockUtcOffsetAt(epochSeconds);
  int64_t localSeconds = (int64_t)epochSeconds + utcOffsetSeconds;
  time_t localTimestamp = (time_t)localSeconds;
  gmtime_r(&localTimestamp, &localTime); // the offset is already added, so no time zone is applied
  return true;
}

// Writes the local date and time now as text, "Tue 2026-12-29 14:03:11 UTC-05:00", or "not set"
// while the clock is not set; the log and the status reply show it.
void formatClockText(char *output, size_t outputSize) {
  struct tm localTime;
  bool timeKnown = readLocalTime(localTime);
  if (!timeKnown) {
    snprintf(output, outputSize, "not set");
    return;
  }
  uint32_t epochSeconds = clockEpochSeconds();
  int32_t utcOffsetSeconds = clockUtcOffsetAt(epochSeconds);
  char offsetSign = '+';
  int32_t offsetMagnitudeSeconds = utcOffsetSeconds;
  if (utcOffsetSeconds < 0) {
    offsetSign = '-';
    offsetMagnitudeSeconds = -utcOffsetSeconds;
  }
  uint32_t offsetTotalMinutes = (uint32_t)offsetMagnitudeSeconds / SECONDS_PER_MINUTE;
  uint32_t offsetHours = offsetTotalMinutes / MINUTES_PER_HOUR;
  uint32_t offsetMinutes = offsetTotalMinutes % MINUTES_PER_HOUR;
  const char *weekdayName = "?";
  bool weekdayKnown = (localTime.tm_wday >= 0) && (localTime.tm_wday < WEEKDAY_NAME_COUNT);
  if (weekdayKnown) {
    weekdayName = WEEKDAY_NAMES[localTime.tm_wday];
  }
  int year = localTime.tm_year + TM_YEAR_BASE;
  int month = localTime.tm_mon + TM_MONTH_BASE;
  snprintf(output, outputSize, "%s %04d-%02d-%02d %02d:%02d:%02d UTC%c%02lu:%02lu", weekdayName,
           year, month, localTime.tm_mday, localTime.tm_hour, localTime.tm_min, localTime.tm_sec,
           offsetSign, (unsigned long)offsetHours, (unsigned long)offsetMinutes);
}

// Reads a whole number from the server's JSON by its name: for name "offset" the -18000 of
// "offset":-18000. Returns false when the name is missing or no number follows it.
static bool findReplyNumber(const char *json, const char *name, int64_t &value) {
  char quotedName[REPLY_NAME_TEXT_SIZE];
  snprintf(quotedName, sizeof(quotedName), "\"%s\":", name);
  const char *nameStart = strstr(json, quotedName);
  if (nameStart == nullptr) {
    return false;
  }
  size_t quotedNameLength = strlen(quotedName);
  const char *numberStart = nameStart + quotedNameLength;
  char *numberEnd = nullptr;
  long long parsedValue = strtoll(numberStart, &numberEnd, 10);
  bool numberRead = (numberEnd != numberStart);
  if (!numberRead) {
    return false;
  }
  value = parsedValue;
  return true;
}

// Reads the server's whole HTTP reply into timeReply. Returns false unless it is a 200 whose
// JSON has every number, each within its range (a time from 2026 on, offsets within 14 hours).
static bool parseTimeReply(const char *reply, TimeReply &timeReply) {
  size_t replyLength = strlen(reply);
  const char statusCodeText[] = " 200";
  size_t statusCodeLength = strlen(statusCodeText);
  bool hasStatusLine = (replyLength >= HTTP_STATUS_CODE_POSITION + statusCodeLength);
  if (!hasStatusLine) {
    return false;
  }
  bool isHttp = (strncmp(reply, "HTTP/1.", 7) == 0);
  bool isOk = (strncmp(reply + HTTP_STATUS_CODE_POSITION, statusCodeText, statusCodeLength) == 0);
  if (!isHttp || !isOk) {
    return false;
  }
  const char *headersEnd = strstr(reply, "\r\n\r\n");
  if (headersEnd == nullptr) {
    return false;
  }
  const char *json = headersEnd;
  int64_t epochSeconds = 0;
  int64_t milliseconds = 0;
  int64_t utcOffsetSeconds = 0;
  int64_t offsetChangeEpoch = 0;
  int64_t nextUtcOffsetSeconds = 0;
  bool allFound = findReplyNumber(json, "epoch", epochSeconds)
                  && findReplyNumber(json, "ms", milliseconds)
                  && findReplyNumber(json, "offset", utcOffsetSeconds)
                  && findReplyNumber(json, "nextChange", offsetChangeEpoch)
                  && findReplyNumber(json, "nextOffset", nextUtcOffsetSeconds);
  if (!allFound) {
    return false;
  }
  bool epochInRange = (epochSeconds >= CLOCK_EPOCH_MIN) && (epochSeconds <= UINT32_MAX);
  bool millisecondsInRange = (milliseconds >= 0) && (milliseconds < MS_PER_SECOND);
  bool offsetInRange = (utcOffsetSeconds >= -UTC_OFFSET_LIMIT_S) && (utcOffsetSeconds <= UTC_OFFSET_LIMIT_S);
  bool changeInRange = (offsetChangeEpoch >= 0) && (offsetChangeEpoch <= UINT32_MAX);
  bool nextOffsetInRange = (nextUtcOffsetSeconds >= -UTC_OFFSET_LIMIT_S) && (nextUtcOffsetSeconds <= UTC_OFFSET_LIMIT_S);
  bool allInRange = epochInRange && millisecondsInRange && offsetInRange && changeInRange && nextOffsetInRange;
  if (!allInRange) {
    return false;
  }
  timeReply.epochSeconds = (uint32_t)epochSeconds;
  timeReply.milliseconds = (uint16_t)milliseconds;
  timeReply.utcOffsetSeconds = (int32_t)utcOffsetSeconds;
  timeReply.offsetChangeEpoch = (uint32_t)offsetChangeEpoch;
  timeReply.nextUtcOffsetSeconds = (int32_t)nextUtcOffsetSeconds;
  return true;
}

// Starts the wait for the next sync attempt: scheduleTimeSync(TIME_SYNC_INTERVAL_MS)
static void scheduleTimeSync(uint32_t waitMs) {
  timeSyncPhase = TIME_SYNC_WAITING;
  timeSyncWaitStartMs = millis();
  timeSyncWaitMs = waitMs;
}

// Sets the clock from the server's answer, as of now, and schedules the next sync in
// TIME_SYNC_INTERVAL_MS.
static void setClock(const TimeReply &timeReply) {
  bool firstSync = !clockValid;
  int64_t correctionMs = 0;
  uint64_t epochWholeMs = (uint64_t)timeReply.epochSeconds * MS_PER_SECOND;
  uint64_t newEpochMs = epochWholeMs + timeReply.milliseconds;
  if (!firstSync) {
    uint64_t oldEpochMs = clockEpochMs();
    correctionMs = (int64_t)newEpochMs - (int64_t)oldEpochMs;
  }
  clockSyncEpochMs = newEpochMs;
  clockSyncUptimeUs = time_us_64();
  clockUtcOffsetSeconds = timeReply.utcOffsetSeconds;
  clockOffsetChangeEpoch = timeReply.offsetChangeEpoch;
  clockNextUtcOffsetSeconds = timeReply.nextUtcOffsetSeconds;
  clockValid = true;
  timeSyncFailedAttempts = 0;
  scheduleTimeSync(TIME_SYNC_INTERVAL_MS);
  char clockText[CLOCK_TEXT_SIZE];
  formatClockText(clockText, sizeof(clockText));
  if (firstSync) {
    timeSyncLog("clock set: %s", clockText);
  } else {
    timeSyncLog("clock synced (%+ld ms): %s", (long)correctionMs, clockText);
  }
}

// Ends a failed sync attempt and schedules what follows (see the clock's constants): the next
// attempt in TIME_SYNC_RETRY_INTERVAL_MS, or, after TIME_SYNC_ATTEMPTS failures with a clock
// that is set, the next round in TIME_SYNC_INTERVAL_MS. A clock never set logs only its first
// TIME_SYNC_ATTEMPTS failures, so hours without the server do not fill the log.
static void failTimeSync(const char *reason) {
  timeClient.stop();
  timeSyncLastFailure = reason;
  if (timeSyncFailedAttempts < UINT16_MAX) {
    timeSyncFailedAttempts = timeSyncFailedAttempts + 1;
  }
  unsigned int failedAttempts = timeSyncFailedAttempts;
  unsigned int attemptsPerRound = TIME_SYNC_ATTEMPTS;
  if (!clockValid) {
    scheduleTimeSync(TIME_SYNC_RETRY_INTERVAL_MS);
    bool worthLogging = (timeSyncFailedAttempts <= TIME_SYNC_ATTEMPTS);
    if (worthLogging) {
      uint32_t retrySeconds = TIME_SYNC_RETRY_INTERVAL_MS / MS_PER_SECOND;
      uint32_t retryMinutes = retrySeconds / SECONDS_PER_MINUTE;
      timeSyncLog("time sync failed (%s), clock not set, retrying every %lu min", reason, (unsigned long)retryMinutes);
    }
    return;
  }
  bool attemptsLeft = (timeSyncFailedAttempts < TIME_SYNC_ATTEMPTS);
  if (attemptsLeft) {
    scheduleTimeSync(TIME_SYNC_RETRY_INTERVAL_MS);
    timeSyncLog("time sync failed (%s), attempt %u of %u", reason, failedAttempts, attemptsPerRound);
    return;
  }
  timeSyncLog("time sync failed (%s), given up after %u attempts, clock kept", reason, attemptsPerRound);
  timeSyncFailedAttempts = 0;
  scheduleTimeSync(TIME_SYNC_INTERVAL_MS);
}

// Starts a sync attempt: connects to the server and sends the request; the reply is read by
// readTimeSyncReply() over the following loops. The connection is the one step that waits, a
// few ms on the LAN and at most TIME_SERVER_CONNECT_TIMEOUT_MS with the server's host down.
static void startTimeSync() {
  timeClient.setTimeout(TIME_SERVER_CONNECT_TIMEOUT_MS);
  int connected = timeClient.connect(timeServerAddress, TIME_SERVER_PORT);
  if (!connected) {
    failTimeSync("server not reachable");
    return;
  }
  timeClient.print("GET ");
  timeClient.print(TIME_SERVER_PATH);
  timeClient.print(" HTTP/1.0\r\nHost: ");
  timeClient.print(timeServerAddress);
  timeClient.print("\r\nConnection: close\r\n\r\n");
  timeReplyLength = 0;
  timeSyncRequestMs = millis();
  timeSyncPhase = TIME_SYNC_READING;
}

// Reads what has arrived of the server's reply, without waiting. Once the server has closed
// the connection the reply is whole: the clock is set from it, or the attempt fails. An
// attempt whose reply is not whole after TIME_REPLY_TIMEOUT_MS fails too.
static void readTimeSyncReply() {
  uint16_t lastStorablePosition = TIME_REPLY_BUFFER_SIZE - 1; // one byte is kept for the terminator
  while (timeClient.available()) {
    int receivedValue = timeClient.read();
    bool bufferHasSpace = (timeReplyLength < lastStorablePosition);
    if (bufferHasSpace) {
      timeReplyBuffer[timeReplyLength] = (char)receivedValue;
      timeReplyLength = timeReplyLength + 1;
    }
  }
  bool replyWhole = !timeClient.connected();
  if (replyWhole) {
    timeClient.stop();
    timeReplyBuffer[timeReplyLength] = NULL_TERMINATOR;
    TimeReply timeReply;
    bool replyValid = parseTimeReply(timeReplyBuffer, timeReply);
    if (replyValid) {
      setClock(timeReply);
    } else {
      failTimeSync("bad reply");
    }
    return;
  }
  uint32_t msSinceRequest = millis() - timeSyncRequestMs;
  bool timedOut = (msSinceRequest > TIME_REPLY_TIMEOUT_MS);
  if (timedOut) {
    failTimeSync("no reply");
  }
}

// Keeps the clock in step with the server; call it on every pass of the superloop. An attempt
// that is due waits until mayConnect is true, which is not a failed attempt: pass false while
// Wi-Fi is down, or while the loop must not be held up (connecting can take
// TIME_SERVER_CONNECT_TIMEOUT_MS).
//   updateTimeSync(wifiConnected && !fadeRunning);
void updateTimeSync(bool mayConnect) {
  if (timeSyncPhase == TIME_SYNC_READING) {
    readTimeSyncReply();
    return;
  }
  uint32_t msWaited = millis() - timeSyncWaitStartMs;
  bool attemptDue = (msWaited >= timeSyncWaitMs);
  if (!attemptDue) {
    return;
  }
  // the wait is over for good, however long the attempt is held up: without this, millis()
  // wrapping round (every 49.7 days) could start the wait again
  timeSyncWaitMs = 0;
  if (!mayConnect) {
    return;
  }
  startTimeSync();
}

// Makes a sync attempt due now, as the first of a new round; updateTimeSync() starts it.
// Returns false, changing nothing, while an attempt is already running.
bool requestTimeSyncNow() {
  bool attemptRunning = (timeSyncPhase == TIME_SYNC_READING);
  if (attemptRunning) {
    return false;
  }
  timeSyncFailedAttempts = 0;
  scheduleTimeSync(0);
  return true;
}

// Returns how long ago the clock was last set from the server, in seconds, or 0 while it is
// not set.
uint32_t clockSecondsSinceSync() {
  if (!clockValid) {
    return 0;
  }
  uint64_t usSinceSync = time_us_64() - clockSyncUptimeUs;
  uint64_t msSinceSync = usSinceSync / US_PER_MS;
  uint64_t secondsSinceSync = msSinceSync / MS_PER_SECOND;
  return (uint32_t)secondsSinceSync;
}

// Writes when the server is asked next and how the last attempts went, for a status reply:
// "in 43140 s, 0 failed in a row (last failure: none)", or "reading the server's reply" while
// an attempt runs.
void formatTimeSyncState(char *output, size_t outputSize) {
  if (timeSyncPhase == TIME_SYNC_READING) {
    snprintf(output, outputSize, "reading the server's reply");
    return;
  }
  uint32_t msWaited = millis() - timeSyncWaitStartMs;
  uint32_t secondsUntilAttempt = 0;
  bool waitRemaining = (msWaited < timeSyncWaitMs);
  if (waitRemaining) {
    uint32_t msUntilAttempt = timeSyncWaitMs - msWaited;
    secondsUntilAttempt = msUntilAttempt / MS_PER_SECOND;
  }
  unsigned int failedAttempts = timeSyncFailedAttempts;
  snprintf(output, outputSize, "in %lu s, %u failed in a row (last failure: %s)",
           (unsigned long)secondsUntilAttempt, failedAttempts, timeSyncLastFailure);
}

// Sets the server asked for the time and the log the module writes to; call once from setup(),
// before the first updateTimeSync(). serverAddress must stay valid (a constant from creds.h).
//   beginTimeSync(automate_server, logMessage);
void beginTimeSync(const char *serverAddress, TimeSyncLogFunction logFunction) {
  timeServerAddress = serverAddress;
  timeSyncLog = logFunction;
  scheduleTimeSync(0); // the first sync is due at once
}
