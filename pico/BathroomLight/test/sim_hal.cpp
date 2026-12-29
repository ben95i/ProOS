// =====================================================================================
// test/sim_hal.cpp
// BathroomLight host test: the simulated hardware behind the mocks (test/mocks/). It keeps the
// clock, records every pin and PWM write, EEPROM commit, Wi-Fi call and sensor library call
// in the transcript, plays the C4002's report stream into Serial1, hands HTTP requests to
// the firmware's server and answers its time requests as the Automate server would.
// =====================================================================================
#include <Arduino.h>
#include <WiFi.h>
#include <EEPROM.h>
#include <DFRobot_C4002.h>
#include <sys/mman.h>
#include <deque>
#include <map>
#include <vector>

#include "sim.h"

// ---- clock ----
uint64_t simTimeUs = 0;
uint32_t simMillisOffset = 0;
static const uint64_t US_PER_MS = 1000;
static const uint64_t US_PER_SECOND = 1000000;

// Moves the simulated clock on.
void simAdvanceMs(uint32_t milliseconds) {
  simTimeUs = simTimeUs + (uint64_t)milliseconds * US_PER_MS;
}

uint32_t millis() {
  uint32_t msSinceBoot = (uint32_t)(simTimeUs / US_PER_MS);
  return msSinceBoot + simMillisOffset;
}

uint64_t time_us_64() {
  return simTimeUs;
}

// ---- transcript ----
// PWM writes come hundreds to a fade, so they are gathered and written as one summary line:
// how many, when, the first, last, lowest and highest duty, and a hash of every duty with its
// time, which changes if any single write does.
struct PwmRun {
  uint32_t count = 0;
  uint8_t pin = 0;
  int firstDuty = 0;
  int lastDuty = 0;
  int lowestDuty = 0;
  int highestDuty = 0;
  uint64_t firstUs = 0;
  uint64_t lastUs = 0;
  uint32_t hash = 0;
};
static PwmRun pwmRun;
static const uint32_t FNV_OFFSET = 2166136261u;
static const uint32_t FNV_PRIME_VALUE = 16777619u;

// Adds the bytes of a value to an FNV-1a hash.
static uint32_t hashBytes(uint32_t hash, const void *data, size_t length) {
  const uint8_t *bytes = (const uint8_t *)data;
  for (size_t index = 0; index < length; index++) {
    hash = hash ^ bytes[index];
    hash = hash * FNV_PRIME_VALUE;
  }
  return hash;
}

// Prints a time since boot as seconds with milliseconds: "    12.345".
static void printTime(uint64_t timeUs) {
  unsigned long long seconds = timeUs / US_PER_SECOND;
  unsigned long long milliseconds = (timeUs / US_PER_MS) % 1000;
  printf("%6llu.%03llu", seconds, milliseconds);
}

// Starts a transcript line with the current time.
static void printStamp() {
  printf("+");
  printTime(simTimeUs);
  printf("  ");
}

void simFlushPwm() {
  if (pwmRun.count == 0) {
    return;
  }
  printStamp();
  printf("pwm pin %u: %u writes from +", pwmRun.pin, pwmRun.count);
  printTime(pwmRun.firstUs);
  printf(" to +");
  printTime(pwmRun.lastUs);
  printf(", duty first %d last %d lowest %d highest %d, hash %08x\n", pwmRun.firstDuty, pwmRun.lastDuty,
         pwmRun.lowestDuty, pwmRun.highestDuty, pwmRun.hash);
  pwmRun = PwmRun();
}

void simRecord(const char *format, ...) {
  simFlushPwm();
  printStamp();
  va_list arguments;
  va_start(arguments, format);
  vprintf(format, arguments);
  va_end(arguments);
  printf("\n");
}

// ---- delay, pins and PWM ----
void delay(uint32_t milliseconds) {
  simRecord("delay %u ms", milliseconds);
  simAdvanceMs(milliseconds);
}

void pinMode(uint8_t pin, int mode) {
  const char *modeName = "INPUT";
  if (mode == OUTPUT) {
    modeName = "OUTPUT";
  }
  simRecord("pinMode pin %u %s", pin, modeName);
}

void digitalWrite(uint8_t pin, int level) {
  const char *levelName = "LOW";
  if (level == HIGH) {
    levelName = "HIGH";
  }
  simRecord("pin %u = %s", pin, levelName);
}

void analogWrite(uint8_t pin, int dutyCycle) {
  bool otherPin = (pwmRun.count > 0) && (pwmRun.pin != pin);
  if (otherPin) {
    simFlushPwm();
  }
  if (pwmRun.count == 0) {
    pwmRun.pin = pin;
    pwmRun.firstDuty = dutyCycle;
    pwmRun.lowestDuty = dutyCycle;
    pwmRun.highestDuty = dutyCycle;
    pwmRun.firstUs = simTimeUs;
    pwmRun.hash = FNV_OFFSET;
  }
  if (dutyCycle < pwmRun.lowestDuty) {
    pwmRun.lowestDuty = dutyCycle;
  }
  if (dutyCycle > pwmRun.highestDuty) {
    pwmRun.highestDuty = dutyCycle;
  }
  pwmRun.count = pwmRun.count + 1;
  pwmRun.lastDuty = dutyCycle;
  pwmRun.lastUs = simTimeUs;
  pwmRun.hash = hashBytes(pwmRun.hash, &dutyCycle, sizeof(dutyCycle));
  pwmRun.hash = hashBytes(pwmRun.hash, &simTimeUs, sizeof(simTimeUs));
}

void analogWriteFreq(uint32_t frequencyHz) {
  simRecord("pwm frequency %u Hz", frequencyHz);
}

void analogWriteRange(uint32_t range) {
  simRecord("pwm range %u", range);
}

// ---- flash and EEPROM ----
SimFlash *simFlash = nullptr;
EEPROMClass EEPROM;
static const uint8_t FLASH_ERASED_BYTE = 0xFF;
static const size_t EEPROM_BYTES_SHOWN = 40; // the settings block and a little more

void simCreateFlash() {
  void *sharedMemory = mmap(nullptr, sizeof(SimFlash), PROT_READ | PROT_WRITE, MAP_SHARED | MAP_ANONYMOUS, -1, 0);
  if (sharedMemory == MAP_FAILED) {
    perror("mmap");
    exit(2);
  }
  simFlash = (SimFlash *)sharedMemory;
  memset(simFlash->bytes, FLASH_ERASED_BYTE, sizeof(simFlash->bytes));
  simFlash->failingCommits = 0;
}

void EEPROMClass::begin(size_t size) {
  usedSize = size;
  memcpy(ramCopy, simFlash->bytes, usedSize);
  simRecord("eeprom begin %zu bytes", size);
}

void EEPROMClass::write(int address, uint8_t value) {
  ramCopy[address] = value;
}

bool EEPROMClass::commit() {
  if (simFlash->failingCommits > 0) {
    simFlash->failingCommits = simFlash->failingCommits - 1;
    simRecord("eeprom commit FAILED");
    return false;
  }
  memcpy(simFlash->bytes, ramCopy, usedSize);
  std::string shownBytes;
  for (size_t index = 0; index < EEPROM_BYTES_SHOWN; index++) {
    char byteText[4];
    snprintf(byteText, sizeof(byteText), "%02x", ramCopy[index]);
    shownBytes += byteText;
  }
  bool restErased = true;
  for (size_t index = EEPROM_BYTES_SHOWN; index < usedSize; index++) {
    if (ramCopy[index] != FLASH_ERASED_BYTE) {
      restErased = false;
    }
  }
  const char *restText = "the rest erased";
  if (!restErased) {
    restText = "THE REST HOLDS DATA";
  }
  simRecord("eeprom commit: %s, %s", shownBytes.c_str(), restText);
  return true;
}

// ---- Wi-Fi ----
bool simWifiUp = true;
WiFiClass WiFi;
cyw43_t cyw43_state;
static bool wifiJoinWanted = false; // begin() was called and disconnect() has not been since

// True while the firmware has asked to join and the access point is in reach.
static bool wifiJoined() {
  return wifiJoinWanted && simWifiUp;
}

IPAddress::IPAddress(uint8_t first, uint8_t second, uint8_t third, uint8_t fourth) {
  octets[0] = first;
  octets[1] = second;
  octets[2] = third;
  octets[3] = fourth;
}

String IPAddress::toString() const {
  char text[16];
  snprintf(text, sizeof(text), "%u.%u.%u.%u", octets[0], octets[1], octets[2], octets[3]);
  return String(text);
}

void WiFiClass::mode(WiFiMode_t wifiMode) {
  simRecord("wifi mode %d", (int)wifiMode);
}

void WiFiClass::setHostname(const char *name) {
  simRecord("wifi hostname %s", name);
}

int WiFiClass::begin(const char *networkName, const char *password) {
  simRecord("wifi begin %s (password of %zu characters)", networkName, strlen(password));
  wifiJoinWanted = true;
  return 0;
}

wl_status_t WiFiClass::status() {
  if (wifiJoined()) {
    return WL_CONNECTED;
  }
  return WL_DISCONNECTED;
}

IPAddress WiFiClass::localIP() {
  return IPAddress(192, 168, 1, 21);
}

int32_t WiFiClass::RSSI() {
  return -58;
}

void WiFiClass::disconnect() {
  simRecord("wifi disconnect");
  wifiJoinWanted = false;
}

int cyw43_wifi_pm(cyw43_t *state, uint32_t powerManagement) {
  state->powerManagement = powerManagement;
  simRecord("wifi power management 0x%06x", powerManagement);
  return 0;
}

// ---- HTTP clients of the firmware's server ----
static std::shared_ptr<SimConnection> waitingHttpClient; // queued, not yet accepted
static std::string lastHttpReply;
static bool httpReplyReady = false;
static const uint32_t STALLED_CLIENT_WAIT_MS = 10; // time that passes each time a stalled client is polled

void simQueueHttpRequest(const std::string &request, bool stalls, bool closesAfterData) {
  waitingHttpClient = std::make_shared<SimConnection>();
  waitingHttpClient->open = true;
  waitingHttpClient->incoming = request;
  waitingHttpClient->incomingStalls = stalls;
  waitingHttpClient->peerClosesAfterData = closesAfterData;
  httpReplyReady = false;
  lastHttpReply.clear();
}

bool simHttpReplyReady() {
  return httpReplyReady;
}

std::string simTakeHttpReply() {
  httpReplyReady = false;
  return lastHttpReply;
}

WiFiServer::WiFiServer(uint16_t serverPort) : port(serverPort) {
}

void WiFiServer::begin() {
  simRecord("http server begins on port %u", port);
}

WiFiClient WiFiServer::accept() {
  bool clientWaiting = (waitingHttpClient != nullptr);
  if (!clientWaiting || !wifiJoined()) {
    return WiFiClient();
  }
  std::shared_ptr<SimConnection> accepted = waitingHttpClient;
  waitingHttpClient = nullptr;
  return WiFiClient(accepted);
}

// ---- the Automate time server ----
SimTimeServerMode simTimeServerMode = TIME_SERVER_OK;
int64_t simEpochMsAtBoot = 1798570991412LL; // Tue 2026-12-29 14:03:11.412 in New York
int32_t simUtcOffsetSeconds = -18000;
uint32_t simNextOffsetChange = 0;
int32_t simNextUtcOffsetSeconds = -18000;
static const uint64_t TIME_REPLY_HALF_US = 10000;  // half the reply has arrived this long after connecting
static const uint64_t TIME_REPLY_WHOLE_US = 30000; // all of it, and the server closes
static const uint32_t TIME_CONNECT_TIMEOUT_MS = 1000; // a refused connection takes the firmware's connect timeout
static const size_t TRUNCATED_BODY_LENGTH = 30;

// Builds the time server's reply for the mode it is in, as the node API's GET /api/time
// answers behind lighttpd.
static std::string timeServerReply() {
  int64_t nowMs = simEpochMsAtBoot + (int64_t)(simTimeUs / US_PER_MS);
  long long epochSeconds = nowMs / 1000;
  long long epochMs = nowMs % 1000;
  char body[256];
  snprintf(body, sizeof(body),
           "{\"epoch\":%lld,\"ms\":%lld,\"offset\":%d,\"zone\":\"America/New_York\",\"nextChange\":%u,\"nextOffset\":%d}",
           epochSeconds, epochMs, simUtcOffsetSeconds, simNextOffsetChange, simNextUtcOffsetSeconds);
  std::string headers = "HTTP/1.0 200 OK\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: ";
  headers += std::to_string(strlen(body));
  headers += "\r\nConnection: close\r\n\r\n";
  switch (simTimeServerMode) {
    case TIME_SERVER_OK:
      return headers + body;
    case TIME_SERVER_ERROR:
      return std::string("HTTP/1.0 500 Internal Server Error\r\n\r\n") + body;
    case TIME_SERVER_GARBAGE:
      return "hello";
    case TIME_SERVER_TRUNCATED:
      return headers + std::string(body).substr(0, TRUNCATED_BODY_LENGTH);
    default:
      return "";
  }
}

// Returns text with its line endings and other control characters made visible.
static std::string escapeText(const std::string &text) {
  std::string escaped;
  for (char character : text) {
    if (character == '\r') {
      escaped += "\\r";
    } else if (character == '\n') {
      escaped += "\\n";
    } else if ((unsigned char)character < 0x20 || (unsigned char)character > 0x7E) {
      char code[8];
      snprintf(code, sizeof(code), "\\x%02x", (unsigned char)character);
      escaped += code;
    } else {
      escaped += character;
    }
  }
  return escaped;
}

// ---- WiFiClient ----
WiFiClient::WiFiClient() {
}

WiFiClient::WiFiClient(std::shared_ptr<SimConnection> simConnection) : connection(simConnection) {
}

int WiFiClient::connect(const char *host, uint16_t port) {
  connection = std::make_shared<SimConnection>();
  connection->toTimeServer = true;
  bool refused = (simTimeServerMode == TIME_SERVER_DOWN) || !wifiJoined();
  if (refused) {
    simRecord("connect to %s:%u refused", host, port);
    simAdvanceMs(TIME_CONNECT_TIMEOUT_MS);
    return 0;
  }
  simRecord("connect to %s:%u", host, port);
  connection->open = true;
  connection->incoming = timeServerReply();
  connection->incomingCompleteUs = simTimeUs + TIME_REPLY_WHOLE_US;
  if (simTimeServerMode == TIME_SERVER_SILENT) {
    connection->incomingCompleteUs = UINT64_MAX;
  }
  return 1;
}

void WiFiClient::setTimeout(unsigned long timeoutMs) {
  (void)timeoutMs;
}

void WiFiClient::setNoDelay(bool noDelay) {
  (void)noDelay;
}

// Bytes of the connection's incoming data that have arrived and are not yet read.
static int bytesWaiting(const std::shared_ptr<SimConnection> &connection) {
  if (connection == nullptr || !connection->open) {
    return 0;
  }
  size_t arrived = connection->incoming.size();
  if (connection->toTimeServer) {
    // the reply trickles in: half first, the rest as the server closes
    bool wholeArrived = (simTimeUs >= connection->incomingCompleteUs);
    uint64_t halfArrivesUs = connection->incomingCompleteUs - (TIME_REPLY_WHOLE_US - TIME_REPLY_HALF_US);
    bool halfArrived = (connection->incomingCompleteUs != UINT64_MAX) && (simTimeUs >= halfArrivesUs);
    if (!wholeArrived && halfArrived) {
      arrived = arrived / 2;
    } else if (!wholeArrived) {
      arrived = 0;
    }
  }
  return (int)(arrived - connection->readPosition);
}

bool WiFiClient::connected() {
  if (connection == nullptr || !connection->open) {
    return false;
  }
  int waiting = bytesWaiting(connection);
  if (connection->toTimeServer) {
    bool serverStillOpen = (simTimeUs < connection->incomingCompleteUs);
    return serverStillOpen || (waiting > 0);
  }
  if (connection->peerClosesAfterData) {
    return waiting > 0;
  }
  return true;
}

int WiFiClient::available() {
  int waiting = bytesWaiting(connection);
  bool stalledClient = (connection != nullptr) && connection->incomingStalls && (waiting == 0);
  if (stalledClient) {
    simAdvanceMs(STALLED_CLIENT_WAIT_MS);
  }
  return waiting;
}

int WiFiClient::read() {
  int waiting = bytesWaiting(connection);
  if (waiting <= 0) {
    return -1;
  }
  uint8_t value = (uint8_t)connection->incoming[connection->readPosition];
  connection->readPosition = connection->readPosition + 1;
  return value;
}

void WiFiClient::print(const char *text) {
  connection->sent += text;
}

void WiFiClient::print(char character) {
  connection->sent += character;
}

void WiFiClient::println() {
  connection->sent += "\r\n";
}

void WiFiClient::println(const char *text) {
  connection->sent += text;
  connection->sent += "\r\n";
}

void WiFiClient::println(size_t number) {
  connection->sent += std::to_string(number);
  connection->sent += "\r\n";
}

void WiFiClient::flush() {
}

void WiFiClient::stop() {
  if (connection == nullptr || !connection->open) {
    return;
  }
  connection->open = false;
  if (connection->toTimeServer) {
    std::string request = escapeText(connection->sent);
    simRecord("connection closed, request was \"%s\"", request.c_str());
    return;
  }
  lastHttpReply = connection->sent;
  httpReplyReady = true;
}

WiFiClient::operator bool() const {
  return (connection != nullptr) && connection->open;
}

// ---- the C4002 sensor ----
bool simSensorAnswering = true;
SimSensorScene simSensorScene;
SimReportLayout simReportLayout = REPORT_LAYOUT_PACKED;
bool simReportBadChecksums = false;
HardwareSerial Serial1;

static std::deque<uint8_t> serialBytes;       // the UART's receive buffer
static size_t serialFifoSize = 32;            // the core's default until setFIFOSize()
static bool sensorReporting = false;          // the report stream is running
static uint8_t sensorReportPeriod = 10;       // tenths of a second between reports
static uint64_t sensorNextReportUs = 0;
static uint16_t sensorRangeClosestCm = 0;     // the sensor's stored settings, its factory values
static uint16_t sensorRangeFarthestCm = 1100; // until the firmware sets them
static uint16_t sensorDisappearDelayS = 1;
static eThreshGroup_t sensorSensitivity[2] = { eMidThreshGroup, eMidThreshGroup };
static eResolutionMode_t sensorResolution = eResolution80Cm;
static std::map<std::string, uint32_t> sensorRejects; // calls to reject, by function name
static const uint32_t SENSOR_EXCHANGE_MS = 5;        // one answered library exchange
static const uint32_t SENSOR_NO_ANSWER_MS = 100;     // one unanswered exchange
static const uint8_t SENSOR_REPORTS_PAUSED = 255;
static const uint64_t US_PER_REPORT_PERIOD_UNIT = 100000;
static const size_t REPORT_FRAME_DATA_INDEX = 12;
static const size_t REPORT_DATA_HEADER_LENGTH = 4;

void simSensorReject(const char *callName, uint32_t count) {
  sensorRejects[callName] = count;
}

void simSerialInject(const uint8_t *bytes, size_t length) {
  for (size_t index = 0; index < length; index++) {
    serialBytes.push_back(bytes[index]);
  }
}

// One library exchange with the sensor: time passes, the library flushes the serial port, and
// the call is recorded with its outcome. Returns true when the sensor accepted it.
static bool sensorExchange(const char *callName, const char *detailFormat, ...) {
  char detail[96];
  va_list arguments;
  va_start(arguments, detailFormat);
  vsnprintf(detail, sizeof(detail), detailFormat, arguments);
  va_end(arguments);
  serialBytes.clear();
  if (!simSensorAnswering) {
    simRecord("c4002 %s(%s) -> no answer", callName, detail);
    simAdvanceMs(SENSOR_NO_ANSWER_MS);
    return false;
  }
  simAdvanceMs(SENSOR_EXCHANGE_MS);
  auto reject = sensorRejects.find(callName);
  bool rejected = (reject != sensorRejects.end()) && (reject->second > 0);
  if (rejected) {
    reject->second = reject->second - 1;
    simRecord("c4002 %s(%s) -> rejected", callName, detail);
    return false;
  }
  simRecord("c4002 %s(%s) -> accepted", callName, detail);
  return true;
}

// Writes a 16-bit value into a frame, low byte first.
static void putLittleEndian(std::vector<uint8_t> &frame, size_t index, uint16_t value) {
  frame[index] = (uint8_t)(value & 0xFF);
  frame[index + 1] = (uint8_t)(value >> 8);
}

// Builds one detection report for the scene and puts it in the UART's buffer. A target beyond
// the sensor's detect range is not reported, as on the real sensor.
static void queueReportFrame() {
  size_t dataLength = 18;
  size_t presenceDistanceIndex = 9;
  size_t presenceEnergyIndex = 11;
  size_t motionDistanceIndex = 12;
  size_t motionEnergyIndex = 16;
  if (simReportLayout == REPORT_LAYOUT_ALIGNED) {
    dataLength = 20;
    presenceDistanceIndex = 10;
    presenceEnergyIndex = 12;
    motionDistanceIndex = 14;
    motionEnergyIndex = 18;
  }
  if (simReportLayout == REPORT_LAYOUT_UNKNOWN) {
    dataLength = 19;
  }
  bool motionInRange = simSensorScene.motionSeen && (simSensorScene.motionCm <= sensorRangeFarthestCm);
  bool presenceInRange = simSensorScene.presenceSeen && (simSensorScene.presenceCm <= sensorRangeFarthestCm);
  uint8_t targetState = eNoTarget;
  if (presenceInRange) {
    targetState = ePresence;
  }
  if (motionInRange) {
    targetState = eMotion;
  }
  size_t frameLength = REPORT_FRAME_DATA_INDEX + dataLength + 2;
  std::vector<uint8_t> frame(frameLength, 0);
  frame[0] = FRAME_HEADER1;
  frame[1] = FRAME_HEADER2;
  frame[2] = FRAME_HEADER3;
  frame[3] = FRAME_HEADER4;
  putLittleEndian(frame, 4, (uint16_t)frameLength);
  frame[7] = FRAME_TYPE_NOTIFICATION;
  frame[8] = NOTE_RESULT_CMD;
  putLittleEndian(frame, 10, (uint16_t)(dataLength + REPORT_DATA_HEADER_LENGTH));
  uint8_t *data = &frame[REPORT_FRAME_DATA_INDEX];
  data[0] = targetState;
  bool layoutKnown = (simReportLayout != REPORT_LAYOUT_UNKNOWN);
  if (layoutKnown && presenceInRange) {
    putLittleEndian(frame, REPORT_FRAME_DATA_INDEX + presenceDistanceIndex, simSensorScene.presenceCm);
    data[presenceEnergyIndex] = simSensorScene.presenceEnergy;
  }
  if (layoutKnown && motionInRange) {
    putLittleEndian(frame, REPORT_FRAME_DATA_INDEX + motionDistanceIndex, simSensorScene.motionCm);
    data[motionEnergyIndex] = simSensorScene.motionEnergy;
  }
  size_t checksumIndex = frameLength - 2;
  uint16_t checksum = 0;
  for (size_t index = 0; index < checksumIndex; index++) {
    checksum = (uint16_t)(checksum + frame[index]);
  }
  if (simReportBadChecksums) {
    checksum = (uint16_t)(checksum + 1);
  }
  putLittleEndian(frame, checksumIndex, checksum);
  bool fits = (serialBytes.size() + frame.size() <= serialFifoSize);
  if (!fits) {
    return; // the UART's buffer is full: the report is lost
  }
  for (uint8_t frameByte : frame) {
    serialBytes.push_back(frameByte);
  }
}

// Queues every report that has come due since the last look at the serial port.
static void queueDueReports() {
  while (sensorReporting && sensorNextReportUs <= simTimeUs) {
    queueReportFrame();
    sensorNextReportUs = sensorNextReportUs + (uint64_t)sensorReportPeriod * US_PER_REPORT_PERIOD_UNIT;
  }
}

void HardwareSerial::setTX(uint8_t pin) {
  simRecord("serial1 TX pin %u", pin);
}

void HardwareSerial::setRX(uint8_t pin) {
  simRecord("serial1 RX pin %u", pin);
}

void HardwareSerial::setFIFOSize(size_t size) {
  simRecord("serial1 FIFO %zu bytes", size);
  serialFifoSize = size;
}

int HardwareSerial::available() {
  queueDueReports();
  return (int)serialBytes.size();
}

int HardwareSerial::read() {
  queueDueReports();
  if (serialBytes.empty()) {
    return -1;
  }
  uint8_t value = serialBytes.front();
  serialBytes.pop_front();
  return value;
}

DFRobot_C4002::DFRobot_C4002(HardwareSerial *serialPort, uint32_t baudRate) {
  (void)serialPort;
  (void)baudRate;
}

bool DFRobot_C4002::begin() {
  bool answered = sensorExchange("begin", "");
  if (answered) {
    sensorReporting = false; // the library pauses the reports while the sensor is configured
  }
  return answered;
}

bool DFRobot_C4002::setResolutionMode(eResolutionMode_t mode) {
  bool accepted = sensorExchange("setResolutionMode", "%d", (int)mode);
  if (accepted) {
    sensorResolution = mode;
  }
  return accepted;
}

bool DFRobot_C4002::setReportPeriod(uint8_t period) {
  bool accepted = sensorExchange("setReportPeriod", "%u", period);
  if (!accepted) {
    return false;
  }
  if (period == SENSOR_REPORTS_PAUSED) {
    sensorReporting = false;
    return true;
  }
  sensorReporting = true;
  sensorReportPeriod = period;
  sensorNextReportUs = simTimeUs + (uint64_t)period * US_PER_REPORT_PERIOD_UNIT;
  return true;
}

bool DFRobot_C4002::setLightThresh(float threshold) {
  return sensorExchange("setLightThresh", "%.1f", (double)threshold);
}

bool DFRobot_C4002::setSensitivity(eDistanceGateType_t gateType, eThreshGroup_t sensitivity) {
  bool accepted = sensorExchange("setSensitivity", "gate type %d, %d", (int)gateType, (int)sensitivity);
  if (accepted) {
    sensorSensitivity[gateType] = sensitivity;
  }
  return accepted;
}

bool DFRobot_C4002::configureGate(eDistanceGateType_t gateType, uint8_t *gateStates) {
  // the library takes the state of 25 gates
  uint32_t enabledGates = 0;
  for (uint8_t gate = 0; gate < 25; gate++) {
    enabledGates = enabledGates + gateStates[gate];
  }
  return sensorExchange("configureGate", "gate type %d, %u gates enabled", (int)gateType, enabledGates);
}

bool DFRobot_C4002::setDetectRange(uint16_t closest, uint16_t farthest) {
  bool accepted = sensorExchange("setDetectRange", "%u, %u", closest, farthest);
  if (accepted) {
    sensorRangeClosestCm = closest;
    sensorRangeFarthestCm = farthest;
  }
  return accepted;
}

bool DFRobot_C4002::setTargetDisappearDelay(uint16_t delaySeconds) {
  bool accepted = sensorExchange("setTargetDisappearDelay", "%u", delaySeconds);
  if (accepted) {
    sensorDisappearDelayS = delaySeconds;
  }
  return accepted;
}

sDetectRange_t DFRobot_C4002::getDetectRange() {
  sensorExchange("getDetectRange", "");
  sDetectRange_t range = { sensorRangeClosestCm, sensorRangeFarthestCm };
  return range;
}

uint16_t DFRobot_C4002::getTargetDisappearDelay() {
  sensorExchange("getTargetDisappearDelay", "");
  return sensorDisappearDelayS;
}

eThreshGroup_t DFRobot_C4002::getSensitivity(eDistanceGateType_t gateType) {
  sensorExchange("getSensitivity", "gate type %d", (int)gateType);
  return sensorSensitivity[gateType];
}

eResolutionMode_t DFRobot_C4002::getResolutionMode() {
  sensorExchange("getResolutionMode", "");
  return sensorResolution;
}

eOutpinMode_t DFRobot_C4002::getOutPinMode() {
  sensorExchange("getOutPinMode", "");
  return eOutpinMode3;
}

sLedStatus_t DFRobot_C4002::getLedStatus() {
  sensorExchange("getLedStatus", "");
  sLedStatus_t status = { eLedOff, eLedOn };
  return status;
}
