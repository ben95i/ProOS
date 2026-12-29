// =====================================================================================
// test/light_test.cpp
// BathroomLight host test: runs the real firmware on the simulated hardware (sim_hal.cpp)
// through a set of scenarios and writes everything it does as a transcript. run_tests.sh
// compares each scenario's transcript with the one kept in golden/, so any change in what the
// firmware does shows up as a difference.
//
// A scenario is one or more boots. Each boot runs in a process of its own, forked before the
// firmware has run, so every boot starts with the firmware's variables as they are at
// power-up; only the simulated flash carries over.
//   light_test --list        the scenarios
//   light_test <scenario>    one scenario's transcript, on stdout
// =====================================================================================
#include <sys/wait.h>
#include <unistd.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <string>
#include <vector>

#include "sim.h"

static const uint32_t LOOP_STEP_MS = 10;        // simulated time between two passes of loop()
static const uint32_t LONG_RUN_STEP_MS = 200;   // for hours at a stretch
static const uint32_t MS_PER_SECOND = 1000;
static const uint32_t MS_PER_MINUTE = 60000;
static const uint32_t MS_PER_HOUR = 3600000;
static const uint32_t HTTP_REPLY_LOOPS = 5;     // passes of loop() a reply is waited for

// ---- helpers ----

// Writes a heading into the transcript, saying what the following lines test.
static void note(const char *text) {
  simFlushPwm();
  printf("# %s\n", text);
}

// Runs the firmware's loop for a stretch of simulated time: run(3 * MS_PER_SECOND).
static void run(uint32_t durationMs, uint32_t stepMs = LOOP_STEP_MS) {
  uint64_t endUs = simTimeUs + (uint64_t)durationMs * 1000;
  while (simTimeUs < endUs) {
    loop();
    simAdvanceMs(stepMs);
  }
}

// Powers the firmware up.
static void boot() {
  simRecord("power on");
  setup();
  simRecord("setup() returned");
}

// Adds the bytes of text to an FNV-1a hash, so a reply is compared byte for byte.
static uint32_t hashText(const std::string &text) {
  uint32_t hash = 2166136261u;
  for (char character : text) {
    hash = hash ^ (uint8_t)character;
    hash = hash * 16777619u;
  }
  return hash;
}

// Sends one raw HTTP request to the firmware and records its whole reply: the status line,
// a hash of every byte sent, and the body.
static void sendRequest(const char *label, const std::string &request, bool stalls, bool closesAfterData) {
  simQueueHttpRequest(request, stalls, closesAfterData);
  for (uint32_t pass = 0; pass < HTTP_REPLY_LOOPS && !simHttpReplyReady(); pass++) {
    loop();
    simAdvanceMs(LOOP_STEP_MS);
  }
  if (!simHttpReplyReady()) {
    simRecord("http %s -> never served", label);
    return;
  }
  std::string reply = simTakeHttpReply();
  if (reply.empty()) {
    simRecord("http %s -> closed with no reply", label);
    return;
  }
  size_t statusEnd = reply.find("\r\n");
  std::string statusLine = reply.substr(0, statusEnd);
  size_t headersEnd = reply.find("\r\n\r\n");
  std::string body;
  if (headersEnd != std::string::npos) {
    body = reply.substr(headersEnd + 4);
  }
  simRecord("http %s -> %s, %zu bytes, hash %08x", label, statusLine.c_str(), reply.size(), hashText(reply));
  size_t lineStart = 0;
  while (lineStart < body.size()) {
    size_t lineEnd = body.find('\n', lineStart);
    if (lineEnd == std::string::npos) {
      lineEnd = body.size();
    }
    std::string line = body.substr(lineStart, lineEnd - lineStart);
    printf("              | %s\n", line.c_str());
    lineStart = lineEnd + 1;
  }
}

// Sends a GET for a path as curl would: get("/?5,0,200~").
static void get(const std::string &path) {
  std::string request = "GET " + path + " HTTP/1.1\r\nHost: bathroomlight.home:4000\r\nUser-Agent: curl/8.5.0\r\nAccept: */*\r\n\r\n";
  std::string label = "GET " + path;
  sendRequest(label.c_str(), request, false, false);
}

// Sends one command: command(5, 200) requests /?5,0,200~.
static void command(unsigned int number, unsigned int value) {
  char path[48];
  snprintf(path, sizeof(path), "/?%u,0,%u~", number, value);
  get(path);
}

// Requests the status page and the log, which between them show most of the firmware's state.
static void showStatusAndLog() {
  command(10, 0);
  command(9, 0);
}

// Sets who the sensor sees: a moving target and a still one, each with a distance in cm, or
// neither. sees(true, 100, false, 0) is someone walking at 1 m.
static void sees(bool motion, uint16_t motionCm, bool presence, uint16_t presenceCm) {
  simRecord("scene: motion %s at %u cm, presence %s at %u cm", motion ? "yes" : "no", motionCm,
            presence ? "yes" : "no", presenceCm);
  simSensorScene.motionSeen = motion;
  simSensorScene.motionCm = motionCm;
  simSensorScene.motionEnergy = motion ? 60 : 0;
  simSensorScene.presenceSeen = presence;
  simSensorScene.presenceCm = presenceCm;
  simSensorScene.presenceEnergy = presence ? 40 : 0;
}

// Nobody in front of the sensor.
static void seesNobody() {
  sees(false, 0, false, 0);
}

// ---- scenarios ----

// Power-up from an erased flash, then every read command.
static void bootScenario() {
  boot();
  run(3 * MS_PER_SECOND);
  note("every setting read");
  command(8, 0);
  command(8, 1);
  for (unsigned int setting = 2; setting <= 30; setting++) {
    command(8, setting);
  }
  note("every state read");
  command(2, 2);
  command(2, 3);
  command(2, 4);
  command(14, 2);
  command(18, 2);
  command(20, 0);
  note("status, status with the sensor read back, log, newest 3 log lines");
  command(10, 0);
  command(10, 1);
  command(9, 0);
  command(9, 3);
}

// Every command number with a spread of values, valid and not, then requests that are not
// well formed.
static void commandsScenario() {
  boot();
  run(2 * MS_PER_SECOND);
  const unsigned int values[] = { 0, 1, 2, 3, 4, 5, 6, 60, 128, 255, 256, 490, 491, 700, 1260, 2359, 2360, 9999 };
  for (unsigned int number = 0; number <= 27; number++) {
    for (unsigned int value : values) {
      command(number, value);
      run(30);
    }
    run(MS_PER_SECOND);
  }
  run(40 * MS_PER_SECOND);
  showStatusAndLog();
  note("requests that are not well formed");
  const char *paths[] = {
    "/", "/?", "/?~", "/?5~", "/?5,0~", "/?5,,200~", "/api?8,,0~", "/api?5,,170~", "/?5,0,200", "/?,0,200~",
    "/?abc,0,200~", "/?5,0,abc~", "/?5,0,12345~", "/?5,0,-5~", "/?5,0,200~?7,0,60~", "/??5,0,180~", "/?5,0,190,9~",
    "/?005,0,0160~", "/?99999,0,1~", "/?8,0,0~&x=1", "/index.html", "/?5,0,1~~", "/?5.5,0,150~",
    "/?8,0,0000000000000000000000000000000000000000000000000000000000000~",
    "/?,,~", "/?8,0,5~"
  };
  for (const char *path : paths) {
    get(path);
    run(30);
  }
  note("other methods, line endings and broken clients");
  sendRequest("POST", "POST /?8,0,5~ HTTP/1.1\r\nHost: x\r\nContent-Length: 0\r\n\r\n", false, false);
  sendRequest("HTTP/1.0", "GET /?8,0,5~ HTTP/1.0\r\n\r\n", false, false);
  sendRequest("bare line feeds", "GET /?8,0,5~ HTTP/1.1\nHost: x\n\n", false, false);
  sendRequest("command only in a header", "GET / HTTP/1.1\r\nReferer: http://x/?12,0,1~\r\n\r\n", false, false);
  std::string longHeaders = "GET /?8,0,7~ HTTP/1.1\r\nCookie: " + std::string(400, 'c') + "\r\n\r\n";
  sendRequest("headers longer than the buffer", longHeaders, false, false);
  std::string longPath = "GET /" + std::string(300, 'p') + "?8,0,7~ HTTP/1.1\r\n\r\n";
  sendRequest("request line longer than the buffer", longPath, false, false);
  sendRequest("client stalls before the blank line", "GET /?8,0,5~ HTTP/1.1\r\nHost: x\r\n", true, false);
  sendRequest("client hangs up early", "GET /?8,0,5~ HTT", false, true);
  sendRequest("client sends nothing", "", true, false);
  command(8, 0);
  showStatusAndLog();
}

// LED0's fades at every fade time, the fade preview, and commands arriving during a fade.
static void fadesScenario() {
  boot();
  run(2 * MS_PER_SECOND);
  for (unsigned int fadeTime = 1; fadeTime <= 5; fadeTime++) {
    note("a fade time is set (shown as a preview), then on and off");
    command(19, fadeTime);
    run(35 * MS_PER_SECOND);
    command(2, 1);
    run(17 * MS_PER_SECOND);
    command(2, 2);
    command(2, 0);
    run(17 * MS_PER_SECOND);
    command(2, 2);
  }
  note("levels set directly");
  command(19, 2);
  run(6 * MS_PER_SECOND);
  const unsigned int levels[] = { 128, 0, 1, 255, 2, 64, 254, 0, 200 };
  for (unsigned int level : levels) {
    command(3, level);
    run(300);
    command(2, 2);
    run(3 * MS_PER_SECOND);
    command(2, 2);
    command(2, 4);
  }
  note("commands during a fade");
  command(2, 0);
  run(400);
  command(2, 1);
  run(400);
  command(2, 0);
  run(200);
  command(3, 90);
  run(200);
  command(2, 3);
  command(2, 4);
  run(5 * MS_PER_SECOND);
  note("a preview cut short by a command, by a level and by another preview");
  command(19, 3);
  run(500);
  command(2, 0);
  run(5 * MS_PER_SECOND);
  command(19, 3);
  run(1500);
  command(3, 40);
  run(5 * MS_PER_SECOND);
  command(19, 4);
  run(800);
  command(19, 1);
  run(8 * MS_PER_SECOND);
  note("LED1 and both LEDs");
  command(14, 1);
  command(14, 2);
  command(14, 0);
  command(18, 1);
  run(3 * MS_PER_SECOND);
  command(18, 2);
  command(18, 0);
  run(3 * MS_PER_SECOND);
  command(18, 2);
  showStatusAndLog();
}

// Every light mode of each LED against the on and off commands, with and without someone
// in the zone.
static void modesScenario() {
  boot();
  run(2 * MS_PER_SECOND);
  command(19, 1);
  run(4 * MS_PER_SECOND);
  const unsigned int modeCommands[] = { 13, 17 };
  for (unsigned int modeCommand : modeCommands) {
    for (unsigned int mode = 0; mode <= 2; mode++) {
      for (unsigned int occupied = 0; occupied <= 1; occupied++) {
        note("a light mode is set, then every on and off command");
        if (occupied == 1) {
          sees(true, 20, false, 0);
        } else {
          seesNobody();
        }
        run(2 * MS_PER_SECOND);
        command(modeCommand, mode);
        run(2 * MS_PER_SECOND);
        command(18, 2);
        const unsigned int switchCommands[][2] = { { 2, 1 }, { 2, 0 }, { 14, 1 }, { 14, 0 }, { 18, 1 }, { 18, 0 }, { 3, 120 }, { 3, 0 } };
        for (const unsigned int *switchCommand : switchCommands) {
          command(switchCommand[0], switchCommand[1]);
          run(2 * MS_PER_SECOND);
          command(18, 2);
        }
        seesNobody();
        run(35 * MS_PER_SECOND);
        command(18, 2);
      }
    }
    command(modeCommand, 1);
  }
  showStatusAndLog();
}

// Walks someone through the zones: arriving, holding still, stepping back, leaving, in each
// report layout, then reports the firmware must ignore.
static void motionWalk() {
  seesNobody();
  run(2 * MS_PER_SECOND);
  sees(true, 200, false, 0); // beyond both zones
  run(2 * MS_PER_SECOND);
  sees(true, 100, false, 0); // in LED0's zone
  run(3 * MS_PER_SECOND);
  command(10, 0);
  sees(true, 20, false, 0);  // in LED1's zone too
  run(3 * MS_PER_SECOND);
  sees(false, 0, true, 20);  // standing still at the sink
  run(40 * MS_PER_SECOND);
  command(18, 2);
  sees(false, 0, true, 100); // still, further back
  run(40 * MS_PER_SECOND);
  command(18, 2);
  sees(true, 5, true, 100);  // a hand moves at the sensor
  run(2 * MS_PER_SECOND);
  sees(false, 0, true, 140);
  run(20 * MS_PER_SECOND);
  seesNobody();              // gone: the off delays run out
  run(40 * MS_PER_SECOND);
  command(18, 2);
  sees(false, 0, true, 20);  // still presence alone never turns a light on
  run(5 * MS_PER_SECOND);
  command(18, 2);
  sees(true, 0, false, 0);   // right at the sensor
  run(2 * MS_PER_SECOND);
  command(10, 0);
  seesNobody();
  run(40 * MS_PER_SECOND);
}

static void motionScenario() {
  boot();
  run(2 * MS_PER_SECOND);
  note("the packed report layout");
  motionWalk();
  note("the aligned report layout");
  simReportLayout = REPORT_LAYOUT_ALIGNED;
  motionWalk();
  note("a report layout the firmware does not know");
  simReportLayout = REPORT_LAYOUT_UNKNOWN;
  motionWalk();
  simReportLayout = REPORT_LAYOUT_PACKED;
  note("reports with a bad checksum are ignored");
  simReportBadChecksums = true;
  sees(true, 20, false, 0);
  run(3 * MS_PER_SECOND);
  command(10, 0);
  simReportBadChecksums = false;
  seesNobody();
  run(2 * MS_PER_SECOND);
  note("noise, a cut-off frame, a frame of another kind and a frame with a bad length");
  const uint8_t noise[] = { 0x00, 0xFF, 0xFA, 0xFA, 0xF5, 0x12, 0xFA, 0xF5, 0xAA, 0x00 };
  simSerialInject(noise, sizeof(noise));
  const uint8_t cutOffFrame[] = { 0xFA, 0xF5, 0xAA, 0xA5, 0x20, 0x00, 0x00, 0x04, 0x60 };
  simSerialInject(cutOffFrame, sizeof(cutOffFrame));
  run(300);
  const uint8_t otherFrame[] = { 0xFA, 0xF5, 0xAA, 0xA5, 0x0E, 0x00, 0x00, 0x02, 0x10, 0x01, 0x00, 0x00, 0xC9, 0x03 };
  simSerialInject(otherFrame, sizeof(otherFrame));
  const uint8_t badLengthFrame[] = { 0xFA, 0xF5, 0xAA, 0xA5, 0xFF, 0x7F, 0x00, 0x04, 0x60 };
  simSerialInject(badLengthFrame, sizeof(badLengthFrame));
  const uint8_t shortLengthFrame[] = { 0xFA, 0xF5, 0xAA, 0xA5, 0x05, 0x00 };
  simSerialInject(shortLengthFrame, sizeof(shortLengthFrame));
  run(2 * MS_PER_SECOND);
  command(10, 0);
  note("settings changed while someone is there, and lights switched off under them");
  sees(true, 100, false, 0);
  run(2 * MS_PER_SECOND);
  command(5, 50);
  run(2 * MS_PER_SECOND);
  command(7, 5);
  command(16, 3);
  sees(true, 20, false, 0);
  run(2 * MS_PER_SECOND);
  command(2, 0);
  run(2 * MS_PER_SECOND);
  command(14, 0);
  run(2 * MS_PER_SECOND);
  command(18, 2);
  sees(false, 0, true, 20);
  run(10 * MS_PER_SECOND);
  seesNobody();
  run(10 * MS_PER_SECOND);
  showStatusAndLog();
}

// A sensor that is still starting up at power-on, then one that rejects settings.
static void sensorLateScenario() {
  simSensorAnswering = false;
  boot();
  run(5 * MS_PER_SECOND);
  command(10, 0);
  command(5, 100);
  command(10, 1);
  note("the sensor answers, but rejects its sensitivity settings");
  simSensorReject("setSensitivity", 4);
  simSensorAnswering = true;
  run(5 * MS_PER_SECOND);
  sees(true, 60, false, 0);
  run(2 * MS_PER_SECOND);
  command(10, 0);
  note("a range change whose report pause is rejected");
  simSensorReject("setReportPeriod", 3);
  command(5, 120);
  run(MS_PER_SECOND);
  note("a range change the sensor accepts on its second try");
  simSensorReject("setDetectRange", 1);
  command(15, 40);
  run(MS_PER_SECOND);
  note("a read back whose report pause is rejected, then one that works");
  simSensorReject("setReportPeriod", 3);
  command(10, 1);
  command(10, 1);
  note("the sensor stops answering");
  simSensorAnswering = false;
  command(5, 130);
  command(10, 1);
  simSensorAnswering = true;
  run(3 * MS_PER_SECOND);
  showStatusAndLog();
}

// No access point at power-on, then the connection coming and going.
static void wifiScenario() {
  simWifiUp = false;
  boot();
  run(70 * MS_PER_SECOND);
  note("the access point appears");
  simWifiUp = true;
  run(5 * MS_PER_SECOND);
  command(9, 0);
  note("it drops for over a minute, a request meanwhile is never served");
  simWifiUp = false;
  run(10 * MS_PER_SECOND);
  command(8, 0);
  run(60 * MS_PER_SECOND);
  simWifiUp = true;
  run(35 * MS_PER_SECOND);
  showStatusAndLog();
}

// The clock: a time server that fails in every way, a sync on command, day and night
// distances changing over, the retry schedule over a day and a daylight saving change.
static void clockScenario() {
  simTimeServerMode = TIME_SERVER_DOWN;
  boot();
  run(20 * MS_PER_SECOND);
  command(20, 0);
  note("day and night mode on with no clock: day distances");
  command(21, 60);
  command(22, 20);
  command(23, 1410);
  command(24, 1420);
  command(25, 1);
  command(8, 1);
  command(10, 0);
  sees(true, 100, false, 0);
  run(2 * MS_PER_SECOND);
  command(18, 2);
  seesNobody();
  run(35 * MS_PER_SECOND);
  note("the time server is back, and is asked now");
  simTimeServerMode = TIME_SERVER_OK;
  command(20, 1);
  command(20, 1);
  run(2 * MS_PER_SECOND);
  command(20, 0);
  command(8, 1);
  note("14:10, the night starts: someone at 1 m no longer turns LED0 on, at 50 cm they do");
  run(7 * MS_PER_MINUTE);
  command(8, 1);
  command(10, 0);
  sees(true, 100, false, 0);
  run(2 * MS_PER_SECOND);
  command(18, 2);
  sees(true, 50, false, 0);
  run(2 * MS_PER_SECOND);
  command(18, 2);
  note("night distances set at night, and the mode switched off and on");
  command(5, 200);
  command(21, 80);
  command(21, 60);
  command(5, 150);
  command(25, 0);
  command(25, 1);
  command(23, 2300);
  command(23, 1410);
  note("14:20, the night ends with someone still there");
  run(10 * MS_PER_MINUTE);
  command(8, 1);
  seesNobody();
  run(35 * MS_PER_SECOND);
  note("a time server that fails in each way, asked now each time");
  const SimTimeServerMode failures[] = { TIME_SERVER_SILENT, TIME_SERVER_ERROR, TIME_SERVER_GARBAGE, TIME_SERVER_TRUNCATED, TIME_SERVER_DOWN };
  for (SimTimeServerMode failure : failures) {
    simTimeServerMode = failure;
    command(20, 1);
    run(5 * MS_PER_SECOND);
    command(10, 0);
  }
  note("a sync held back while LED0 fades");
  simTimeServerMode = TIME_SERVER_OK;
  command(19, 5);
  command(20, 1);
  run(40 * MS_PER_SECOND);
  note("refused settings");
  command(23, 2400);
  command(24, 1260);
  command(25, 2);
  command(21, 0);
  command(22, 491);
  note("27 hours with the server gone, the night from 22:00 to 07:00, daylight saving at 02:00");
  command(23, 2200);
  command(24, 700);
  simTimeServerMode = TIME_SERVER_DOWN;
  simNextOffsetChange = (uint32_t)(simEpochMsAtBoot / 1000) + 12 * 3600; // set for the next sync that works
  simNextUtcOffsetSeconds = -14400;
  simTimeServerMode = TIME_SERVER_OK;
  command(20, 1);
  run(2 * MS_PER_SECOND);
  simTimeServerMode = TIME_SERVER_DOWN;
  run(27 * MS_PER_HOUR, LONG_RUN_STEP_MS);
  command(20, 0);
  simTimeServerMode = TIME_SERVER_OK;
  run(13 * MS_PER_HOUR, LONG_RUN_STEP_MS);
  showStatusAndLog();
}

// EEPROM, first boot: settings saved after 7 minutes, a change undone, a failed write, and a
// change still pending at power-off.
static void eepromFirstBoot() {
  boot();
  run(2 * MS_PER_SECOND);
  command(5, 200);
  command(7, 45);
  command(3, 100);
  command(13, 2);
  command(25, 1);
  command(23, 2130);
  command(10, 0);
  run(8 * MS_PER_MINUTE);
  note("a setting changed and changed back: nothing is written");
  command(15, 55);
  command(15, 30);
  run(8 * MS_PER_MINUTE);
  note("a write that fails is tried again 7 minutes later");
  simFlash->failingCommits = 1;
  command(16, 20);
  run(8 * MS_PER_MINUTE);
  run(8 * MS_PER_MINUTE);
  note("a change that is still waiting when the power goes");
  command(17, 0);
  run(MS_PER_MINUTE);
  showStatusAndLog();
}

// EEPROM, second boot: the saved settings come back, the pending change is lost.
static void eepromRestoredBoot() {
  boot();
  run(5 * MS_PER_SECOND);
  command(8, 0);
  command(8, 1);
  command(18, 2);
  showStatusAndLog();
}

// EEPROM, third boot: one settings byte has rotted in the flash.
static void eepromCorruptBoot() {
  simRecord("flash byte 9 flipped");
  simFlash->bytes[9] = (uint8_t)(simFlash->bytes[9] ^ 0xFF);
  boot();
  run(5 * MS_PER_SECOND);
  command(8, 0);
  command(8, 1);
  command(13, 2);
  command(5, 77);
  run(8 * MS_PER_MINUTE);
  showStatusAndLog();
}

// EEPROM, fourth boot: the block was saved by another firmware build.
static void eepromOtherBuildBoot() {
  simRecord("flash byte 0 changed: the block's firmware ID is another build's");
  simFlash->bytes[0] = (uint8_t)(simFlash->bytes[0] + 1);
  boot();
  run(5 * MS_PER_SECOND);
  command(8, 0);
  showStatusAndLog();
}

// EEPROM, fifth boot: a flash that cannot be written at all.
static void eepromDeadFlashBoot() {
  simRecord("flash erased and failing every write");
  memset(simFlash->bytes, 0xFF, sizeof(simFlash->bytes));
  simFlash->failingCommits = 1000;
  boot();
  run(5 * MS_PER_SECOND);
  command(5, 90);
  run(8 * MS_PER_MINUTE);
  showStatusAndLog();
}

// millis() wraps 90 s after power-on, in the middle of an off delay, a fade, a pending save
// and a Wi-Fi outage.
static void wrapScenario() {
  simMillisOffset = 0xFFFFFFFFu - 90 * MS_PER_SECOND;
  boot();
  run(2 * MS_PER_SECOND);
  command(19, 5);
  run(35 * MS_PER_SECOND);
  command(5, 170);
  sees(true, 100, false, 0);
  run(30 * MS_PER_SECOND);
  seesNobody();
  simWifiUp = false;
  run(15 * MS_PER_SECOND);
  note("someone arrives 5 s before the wrap and leaves 5 s after it");
  sees(true, 20, false, 0);
  run(10 * MS_PER_SECOND);
  seesNobody();
  run(60 * MS_PER_SECOND);
  simWifiUp = true;
  run(8 * MS_PER_MINUTE);
  command(20, 0);
  showStatusAndLog();
}

// ---- the scenario table and its runner ----
typedef void (*BootFunction)();

struct Scenario {
  const char *name;
  const char *description;
  std::vector<BootFunction> boots;
};

static const std::vector<Scenario> SCENARIOS = {
  { "boot", "power-up from an erased flash and every read command", { bootScenario } },
  { "commands", "every command with valid and refused values, and requests that are not well formed", { commandsScenario } },
  { "fades", "LED0's fades at each fade time, the fade preview, commands during a fade", { fadesScenario } },
  { "modes", "each light mode against the on and off commands", { modesScenario } },
  { "motion", "arriving, holding, leaving in each report layout, and reports to ignore", { motionScenario } },
  { "sensor-late", "a sensor silent at power-on and one that rejects settings", { sensorLateScenario } },
  { "wifi", "no access point at power-on, then the connection coming and going", { wifiScenario } },
  { "clock", "time sync, its failures and retries, day and night distances, daylight saving", { clockScenario } },
  { "eeprom", "saving, a failed write, a restart, a rotten block, another build's block, a dead flash",
    { eepromFirstBoot, eepromRestoredBoot, eepromCorruptBoot, eepromOtherBuildBoot, eepromDeadFlashBoot } },
  { "millis-wrap", "millis() wrapping during an off delay, a fade, a pending save and a Wi-Fi outage", { wrapScenario } }
};

// Runs one boot in a forked process and waits for it. Returns true when it ended normally.
static bool runBoot(BootFunction bootFunction) {
  fflush(stdout);
  pid_t child = fork();
  if (child < 0) {
    perror("fork");
    return false;
  }
  if (child == 0) {
    bootFunction();
    simFlushPwm();
    fflush(stdout);
    _exit(0);
  }
  int status = 0;
  waitpid(child, &status, 0);
  bool endedNormally = WIFEXITED(status) && (WEXITSTATUS(status) == 0);
  return endedNormally;
}

// Runs every boot of a scenario in turn, sharing one flash.
static bool runScenario(const Scenario &scenario) {
  simCreateFlash();
  printf("scenario %s: %s\n", scenario.name, scenario.description);
  bool allEndedNormally = true;
  for (size_t bootIndex = 0; bootIndex < scenario.boots.size(); bootIndex++) {
    printf("\n==== boot %zu ====\n", bootIndex + 1);
    bool endedNormally = runBoot(scenario.boots[bootIndex]);
    if (!endedNormally) {
      printf("BOOT %zu CRASHED\n", bootIndex + 1);
      allEndedNormally = false;
    }
  }
  return allEndedNormally;
}

int main(int argumentCount, char **arguments) {
  bool listWanted = (argumentCount == 2) && (strcmp(arguments[1], "--list") == 0);
  if (listWanted) {
    for (const Scenario &scenario : SCENARIOS) {
      printf("%s\n", scenario.name);
    }
    return 0;
  }
  if (argumentCount != 2) {
    fprintf(stderr, "usage: light_test --list | <scenario>\n");
    return 2;
  }
  for (const Scenario &scenario : SCENARIOS) {
    if (strcmp(scenario.name, arguments[1]) == 0) {
      bool passed = runScenario(scenario);
      return passed ? 0 : 1;
    }
  }
  fprintf(stderr, "light_test: no scenario named %s\n", arguments[1]);
  return 2;
}
