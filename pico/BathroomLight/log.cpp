// =====================================================================================
// log.cpp
// BathroomLight: the rolling log and the log reply. See log.h.
// =====================================================================================
#include <stdarg.h>

#include "log.h"
#include "http.h"

// ---- rolling log (the oldest entries are overwritten, each is stamped with the uptime) ----
const uint8_t LOG_CAPACITY = 60;     // entries kept
const uint8_t TIMESTAMP_TEXT_SIZE = 24; // "+<days>d HH:MM:SS" plus terminator
struct LogEntry {
  uint32_t uptimeMs;             // millis() when logged
  char text[LOG_TEXT_LENGTH];
};
static LogEntry logBuffer[LOG_CAPACITY];
static uint8_t logNextIndex = 0;  // entry that the next message overwrites
static uint8_t logEntryCount = 0; // entries stored so far, up to LOG_CAPACITY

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
static void formatUptime(char *output, size_t outputSize, uint32_t uptimeMs) {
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

// ==== log reply ====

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
