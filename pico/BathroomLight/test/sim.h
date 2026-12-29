// =====================================================================================
// test/sim.h
// BathroomLight host test: the simulated hardware around the firmware (sim_hal.cpp) as the
// scenarios see it. The firmware itself is a black box: the test only calls setup() and
// loop(), sends HTTP requests to its server, sets what the sensor sees, answers its time
// requests and moves the clock, and records everything the firmware does in a transcript.
// =====================================================================================
#pragma once

#include <stdint.h>
#include <stddef.h>
#include <string>

// ---- the firmware's two entry points ----
void setup();
void loop();

// ---- clock ----
extern uint64_t simTimeUs;        // simulated time since boot
extern uint32_t simMillisOffset;  // added to millis(), so a boot can start close to its 49 day wrap
void simAdvanceMs(uint32_t milliseconds);

// ---- transcript ----
// Writes one line stamped with the time since boot: simRecord("pin %u = %d", pin, level).
void simRecord(const char *format, ...);
// Writes the PWM writes gathered since the last line as one summary line (every other line
// does this first, so the order of events is kept).
void simFlushPwm();

// ---- flash (the emulated EEPROM), shared by every boot of a scenario ----
const size_t SIM_FLASH_SIZE = 4096;
struct SimFlash {
  uint8_t bytes[SIM_FLASH_SIZE];
  uint32_t failingCommits; // commits that fail before one works again
};
extern SimFlash *simFlash;
void simCreateFlash(); // erased flash, in memory shared with the forked boots

// ---- Wi-Fi ----
extern bool simWifiUp; // the access point is in reach

// ---- TCP connections ----
struct SimConnection {
  bool open = false;
  bool incomingStalls = false;     // an HTTP client that stops sending: waiting for it passes time
  bool peerClosesAfterData = false; // an HTTP client that hangs up once its bytes are read
  std::string incoming;            // bytes the firmware reads
  size_t readPosition = 0;
  uint64_t incomingCompleteUs = 0; // when all of incoming has arrived, and (time server) the peer closes
  std::string sent;                // bytes the firmware wrote
  bool toTimeServer = false;
};

// ---- HTTP clients of the firmware's server ----
// Queues one request; the firmware's next loop() serves it. Returns nothing: the reply is
// read with simLastHttpReply() after that loop.
void simQueueHttpRequest(const std::string &request, bool stalls, bool closesAfterData);
// What the firmware wrote to the last client it served, and whether it served one.
bool simHttpReplyReady();
std::string simTakeHttpReply();

// ---- the Automate time server ----
enum SimTimeServerMode {
  TIME_SERVER_OK,
  TIME_SERVER_DOWN,      // connection refused after the connect timeout
  TIME_SERVER_SILENT,    // connects, never replies
  TIME_SERVER_ERROR,     // replies 500
  TIME_SERVER_GARBAGE,   // replies text that is no HTTP reply
  TIME_SERVER_TRUNCATED  // closes part way through the reply
};
extern SimTimeServerMode simTimeServerMode;
extern int64_t simEpochMsAtBoot;      // the true time when simTimeUs is 0
extern int32_t simUtcOffsetSeconds;
extern uint32_t simNextOffsetChange;  // epoch of the next daylight saving change, 0 none
extern int32_t simNextUtcOffsetSeconds;

// ---- the C4002 sensor ----
enum SimReportLayout {
  REPORT_LAYOUT_PACKED,  // 18 data bytes
  REPORT_LAYOUT_ALIGNED, // 20 data bytes
  REPORT_LAYOUT_UNKNOWN  // 19 data bytes, which the firmware cannot read distances from
};
struct SimSensorScene {
  bool motionSeen = false;
  uint16_t motionCm = 0;
  uint8_t motionEnergy = 0;
  bool presenceSeen = false;
  uint16_t presenceCm = 0;
  uint8_t presenceEnergy = 0;
};
extern bool simSensorAnswering;         // false: the sensor is still starting up
extern SimSensorScene simSensorScene;   // who is in front of the sensor
extern SimReportLayout simReportLayout;
extern bool simReportBadChecksums;      // every report frame carries a wrong checksum
// The next `count` calls of one library function are rejected: simSensorReject("setDetectRange", 3).
void simSensorReject(const char *callName, uint32_t count);
// Puts raw bytes on the sensor's serial line, ahead of its next report.
void simSerialInject(const uint8_t *bytes, size_t length);
