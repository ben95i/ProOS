// =====================================================================================
// log.h
// BathroomLight: the rolling log, kept in memory: the newest messages, each stamped with the
// uptime, returned over HTTP by command 9. logMessage() takes a printf format:
// logMessage("LED%u on", 1).
// =====================================================================================
#pragma once

#include "common.h"

// ---- rolling log (the oldest entries are overwritten, each is stamped with the uptime) ----
const uint8_t LOG_TEXT_LENGTH = 80;  // max characters per entry, including the terminator

void logMessage(const char *format, ...);

// ---- log reply (command 9) ----
void writeLog(uint16_t requestedEntries);
