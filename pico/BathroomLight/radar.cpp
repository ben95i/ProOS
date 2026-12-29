// =====================================================================================
// radar.cpp
// BathroomLight: the DFRobot C4002 mmWave presence sensor: its configuration, its report
// stream and its sections of the status reply. See radar.h.
// =====================================================================================
#include <DFRobot_C4002.h>

#include "radar.h"
#include "log.h"
#include "http.h"
#include "settings.h"
#include "zones.h"

// ---- GPIO pins ----
const uint8_t RADAR_TX_PIN = 0;        // GP0 (UART0 TX) = physical pin 1, wire to C4002 RX
const uint8_t RADAR_RX_PIN = 1;        // GP1 (UART0 RX) = physical pin 2, wire to C4002 TX

// ---- C4002 mmWave presence sensor ----
const uint32_t RADAR_BAUD_RATE = 115200;        // C4002 factory default
const uint8_t RADAR_REPORT_PERIOD = 1;          // sensor report interval in tenths of a second (100 ms), so a quick
                                                // movement close to the sensor shows up in a report
const eResolutionMode_t RADAR_RESOLUTION = eResolution20Cm; // 20 cm gates out to 4.9 m: the sensor's default 80 cm
                                                // gates can't place anything closer than about 80 cm
const uint8_t RADAR_REPORTS_PAUSED_PERIOD = 255; // report period value that stops the report stream
const uint16_t RADAR_DISAPPEAR_DELAY_S = 5;     // sensor's own hold time after a target leaves its range
const float RADAR_LIGHT_GATING_OFF = 0;         // light threshold 0 = detection never depends on the (covered) light sensor
const eThreshGroup_t RADAR_MOTION_SENSITIVITY = eHighThreshGroup;   // eLowThreshGroup / eMidThreshGroup / eHighThreshGroup
const eThreshGroup_t RADAR_PRESENCE_SENSITIVITY = eMidThreshGroup;  // static presence (breathing, sitting still)
const uint8_t RADAR_CONFIG_ATTEMPTS = 3;        // attempts per configuration command
const uint16_t RADAR_CONFIG_SETTLE_MS = 50;     // pause after an accepted command
const uint16_t RADAR_CONFIG_RETRY_MS = 100;     // pause before retrying a rejected command
const uint32_t RADAR_RETRY_INTERVAL_MS = 2000; // until the sensor answers (e.g. still starting up), try again this often
const uint16_t RADAR_UART_FIFO_SIZE = 256;      // receive buffer, survives short superloop stalls
const uint8_t RADAR_GATE_COUNT_MAX = 25;        // 25 gates at 20 cm resolution, 15 at 80 cm

// report frame: FA F5 AA A5 | length(2, LE, whole frame) | 00 | type | command | response | dataLength(2) | data... | checksum(2, LE)
const uint8_t RADAR_FRAME_MAX = 64;              // largest frame accepted
const uint8_t RADAR_READ_BYTES_PER_LOOP = 128;   // max bytes parsed per superloop pass
const uint8_t RADAR_FRAME_HEADER_LENGTH = 4;
const uint8_t RADAR_FRAME_HEADER[RADAR_FRAME_HEADER_LENGTH] = { FRAME_HEADER1, FRAME_HEADER2, FRAME_HEADER3, FRAME_HEADER4 };
const uint8_t RADAR_FRAME_LENGTH_INDEX = 4;      // 2 bytes, little endian
const uint8_t RADAR_FRAME_LENGTH_FIELD_END = 6;  // bytes received once the length field is complete
const uint8_t RADAR_FRAME_TYPE_INDEX = 7;
const uint8_t RADAR_FRAME_COMMAND_INDEX = 8;
const uint8_t RADAR_FRAME_DATA_LENGTH_INDEX = 10; // 2 bytes, little endian, counts the 4-byte data header too
const uint8_t RADAR_FRAME_DATA_INDEX = 12;        // first data byte, the target state in reports
const uint8_t RADAR_FRAME_CHECKSUM_LENGTH = 2;
const uint8_t RADAR_FRAME_MIN_LENGTH = 14;
const uint8_t RADAR_REPORT_MIN_LENGTH = 15;
const uint8_t RADAR_DATA_HEADER_LENGTH = 4;
const uint8_t RADAR_REPORT_DATA_MAX = 24;         // report data bytes kept for the status reply

// report data layouts from the DFRobot library: 18 bytes when packed, 20 when 32-bit aligned
const uint8_t RADAR_REPORT_PACKED_LENGTH = 18;
const uint8_t RADAR_REPORT_ALIGNED_LENGTH = 20;
struct RadarReportLayout {
  uint8_t presenceDistanceIndex; // 2 bytes, cm
  uint8_t presenceEnergyIndex;   // 0 = no presence target
  uint8_t motionDistanceIndex;   // 2 bytes, cm
  uint8_t motionSpeedIndex;      // 2 bytes, signed, cm/s
  uint8_t motionEnergyIndex;     // 0 = no motion target
};
const RadarReportLayout RADAR_REPORT_PACKED_LAYOUT = { 9, 11, 12, 14, 16 };
const RadarReportLayout RADAR_REPORT_ALIGNED_LAYOUT = { 10, 12, 14, 16, 18 };

// configuration commands sent to the sensor
enum RadarSetting {
  RADAR_SETTING_RESOLUTION,
  RADAR_SETTING_REPORTS_PAUSED,
  RADAR_SETTING_REPORTS_RESUMED,
  RADAR_SETTING_LIGHT_GATING_OFF,
  RADAR_SETTING_MOTION_SENSITIVITY,
  RADAR_SETTING_PRESENCE_SENSITIVITY,
  RADAR_SETTING_MOTION_GATES,
  RADAR_SETTING_PRESENCE_GATES,
  RADAR_SETTING_DETECT_RANGE,
  RADAR_SETTING_DISAPPEAR_DELAY,
  RADAR_SETTING_COUNT
};
// the name each configuration command is logged under, in RadarSetting order
const char *const RADAR_SETTING_NAMES[] = {
  "resolution", "report pause", "report period", "light gating off", "motion sensitivity", "presence sensitivity",
  "motion gates", "presence gates", "detect range", "disappear delay"
};
static_assert(sizeof(RADAR_SETTING_NAMES) / sizeof(RADAR_SETTING_NAMES[0]) == RADAR_SETTING_COUNT, "one name per RadarSetting");
// sent in this order at boot, reports are resumed last so they can't interfere with the replies
// the resolution goes first: it sets how many gates the gate commands cover
const RadarSetting RADAR_BOOT_SEQUENCE[] = {
  RADAR_SETTING_RESOLUTION,
  RADAR_SETTING_LIGHT_GATING_OFF,
  RADAR_SETTING_MOTION_SENSITIVITY,
  RADAR_SETTING_PRESENCE_SENSITIVITY,
  RADAR_SETTING_MOTION_GATES,
  RADAR_SETTING_PRESENCE_GATES,
  RADAR_SETTING_DETECT_RANGE,
  RADAR_SETTING_DISAPPEAR_DELAY,
  RADAR_SETTING_REPORTS_RESUMED
};
const uint8_t RADAR_BOOT_SEQUENCE_LENGTH = sizeof(RADAR_BOOT_SEQUENCE) / sizeof(RADAR_BOOT_SEQUENCE[0]);

// readable names for the status reply, indexed by the library's enum values
const char *const TARGET_NAMES[] = { "none", "static presence", "motion" };
const uint8_t TARGET_NAME_COUNT = sizeof(TARGET_NAMES) / sizeof(TARGET_NAMES[0]);
static_assert(eNoTarget == 0 && ePresence == 1 && eMotion == 2, "TARGET_NAMES follows eTargetState_t");
const char *const SENSITIVITY_NAMES[] = { "low", "medium", "high", "custom (calibrated)" };
const uint8_t SENSITIVITY_NAME_COUNT = sizeof(SENSITIVITY_NAMES) / sizeof(SENSITIVITY_NAMES[0]);
static_assert(eLowThreshGroup == 0 && eMidThreshGroup == 1 && eHighThreshGroup == 2 && eCustomThreshGroup == 3,
              "SENSITIVITY_NAMES follows eThreshGroup_t");

// the library keeps getLedStatus() protected, this exposes it for the status reply
class C4002Sensor : public DFRobot_C4002 {
public:
  using DFRobot_C4002::DFRobot_C4002;
  using DFRobot_C4002::getLedStatus;
};
static C4002Sensor radarSensor(&Serial1, RADAR_BAUD_RATE);

// radar state
static uint8_t radarFrameBuffer[RADAR_FRAME_MAX];
static uint8_t radarFrameReceived = 0;   // bytes of the current frame received so far
static uint16_t radarFrameExpectedLength = 0;   // whole-frame length from the frame's length field
uint8_t radarTargetState = eNoTarget;    // last reported state: 0=none, 1=static presence, 2=motion
static bool radarConfigured = false;     // true once the sensor has answered and been configured
static uint32_t radarLastAttemptMs = 0;  // when the sensor was last tried while it wasn't answering
static uint32_t radarFramesValid = 0;
static uint32_t radarFramesBadChecksum = 0;
static uint32_t radarLastReportMs = 0;
static bool radarHasReport = false;
static uint8_t radarLastReportData[RADAR_REPORT_DATA_MAX]; // data bytes of the latest detection report
static uint8_t radarLastReportDataLength = 0;

// ==== byte helpers ====

// Reads a little-endian 16-bit value from a byte buffer.
static uint16_t readLittleEndianUint16(const uint8_t *buffer, uint16_t index) {
  uint16_t lowByte = buffer[index];
  uint16_t highByte = buffer[index + 1];
  uint16_t shiftedHighByte = highByte << 8;
  uint16_t value = lowByte | shiftedHighByte;
  return value;
}

// ==== C4002 configuration ====

// Discards any partly received report frame. Needed after every library exchange, because
// the library reads (and flushes) the same serial port the report parser uses.
static void resetRadarFrameParser() {
  radarFrameReceived = 0;
}

// Enables every distance gate of one type; the detect range then limits the distance.
static bool enableAllRadarGates(eDistanceGateType_t gateType) {
  uint8_t gateStates[RADAR_GATE_COUNT_MAX];
  memset(gateStates, C4002_ENABLE, sizeof(gateStates));
  bool accepted = radarSensor.configureGate(gateType, gateStates);
  return accepted;
}

// Sends one configuration command to the sensor once; returns true when it was accepted.
static bool sendRadarSetting(RadarSetting setting) {
  switch (setting) {
    case RADAR_SETTING_RESOLUTION:
      return radarSensor.setResolutionMode(RADAR_RESOLUTION);
    case RADAR_SETTING_REPORTS_PAUSED:
      return radarSensor.setReportPeriod(RADAR_REPORTS_PAUSED_PERIOD);
    case RADAR_SETTING_REPORTS_RESUMED:
      return radarSensor.setReportPeriod(RADAR_REPORT_PERIOD);
    case RADAR_SETTING_LIGHT_GATING_OFF:
      // the light sensor is covered: threshold 0 turns off light-level gating, so detection
      // never depends on it, whatever the sensor was left set to
      return radarSensor.setLightThresh(RADAR_LIGHT_GATING_OFF);
    case RADAR_SETTING_MOTION_SENSITIVITY:
      return radarSensor.setSensitivity(eMotionDistGate, RADAR_MOTION_SENSITIVITY);
    case RADAR_SETTING_PRESENCE_SENSITIVITY:
      return radarSensor.setSensitivity(ePresenceDistGate, RADAR_PRESENCE_SENSITIVITY);
    case RADAR_SETTING_MOTION_GATES:
      return enableAllRadarGates(eMotionDistGate);
    case RADAR_SETTING_PRESENCE_GATES:
      return enableAllRadarGates(ePresenceDistGate);
    case RADAR_SETTING_DETECT_RANGE: {
      // limits detection to the LEDs' zones, ignoring movement beyond the farther one
      uint16_t sensorRangeCm = calculateSensorRangeCm();
      return radarSensor.setDetectRange(RADAR_RANGE_CLOSEST_CM, sensorRangeCm);
    }
    case RADAR_SETTING_DISAPPEAR_DELAY:
      // holds detection through brief pauses; short holds make the sensor flip to unoccupied
      // and lock itself out of detecting for a further second each time
      return radarSensor.setTargetDisappearDelay(RADAR_DISAPPEAR_DELAY_S);
    default:
      return false;
  }
}

// Sends a configuration command, retrying when it is rejected; logs it by name if every
// attempt fails. Returns true when the sensor accepted it. Resets the report parser after
// the exchange.
static bool configureRadarSetting(RadarSetting setting) {
  bool accepted = false;
  for (uint8_t attempt = 0; attempt < RADAR_CONFIG_ATTEMPTS; attempt++) {
    accepted = sendRadarSetting(setting);
    if (accepted) {
      delay(RADAR_CONFIG_SETTLE_MS);
      break;
    }
    delay(RADAR_CONFIG_RETRY_MS);
  }
  resetRadarFrameParser();
  if (!accepted) {
    const char *settingName = RADAR_SETTING_NAMES[setting];
    logMessage("C4002 failed to set %s", settingName);
  }
  return accepted;
}

// Sends the detect range (out to the farther trigger distance) to the running sensor. Reports
// are paused around the change: the library takes the first frame it reads as the reply, so a
// report arriving at the same moment would otherwise be mistaken for it, and a rejected change
// would look accepted.
void updateRadarRange() {
  if (!radarConfigured) {
    // the sensor isn't answering yet: it gets the stored range when it is configured
    return;
  }
  bool paused = configureRadarSetting(RADAR_SETTING_REPORTS_PAUSED);
  if (!paused) {
    return;
  }
  configureRadarSetting(RADAR_SETTING_DETECT_RANGE);
  configureRadarSetting(RADAR_SETTING_REPORTS_RESUMED);
}

// Sends every boot setting in RADAR_BOOT_SEQUENCE, carrying on past failures so as much as
// possible is configured. Returns true when every setting was accepted.
static bool applyRadarBootConfiguration() {
  bool allAccepted = true;
  for (uint8_t stepIndex = 0; stepIndex < RADAR_BOOT_SEQUENCE_LENGTH; stepIndex++) {
    RadarSetting setting = RADAR_BOOT_SEQUENCE[stepIndex];
    bool accepted = configureRadarSetting(setting);
    if (!accepted) {
      allAccepted = false;
    }
  }
  return allAccepted;
}

// Tries once to reach the sensor and, when it answers, sends the boot configuration. Returns
// true when the sensor answered. An unanswered attempt blocks for about 0.1 s.
static bool tryStartRadar() {
  radarLastAttemptMs = millis();
  // begin() opens Serial1 and pauses reporting while the sensor is configured
  bool sensorAnswered = radarSensor.begin();
  if (!sensorAnswered) {
    return false;
  }
  bool allAccepted = applyRadarBootConfiguration();
  radarConfigured = true;
  if (allAccepted) {
    logMessage("C4002 ready");
  } else {
    logMessage("C4002 found, configuration incomplete");
  }
  return true;
}

// Sets up UART0 for the sensor and tries it once (setup only). A sensor that is still starting
// up is retried from the superloop, so boot isn't held up and the light stays controllable
// over HTTP in the meantime.
void initRadar() {
  // a larger receive buffer lets reports survive short superloop stalls
  // (Wi-Fi reconnect, slow HTTP client)
  Serial1.setTX(RADAR_TX_PIN);
  Serial1.setRX(RADAR_RX_PIN);
  Serial1.setFIFOSize(RADAR_UART_FIFO_SIZE);
  bool sensorAnswered = tryStartRadar();
  if (!sensorAnswered) {
    logMessage("C4002 not responding yet, retrying every %lus",
               (unsigned long)(RADAR_RETRY_INTERVAL_MS / MS_PER_SECOND));
  }
}

// Retries a sensor that hasn't answered yet, every RADAR_RETRY_INTERVAL_MS, until it does.
void retryRadarWhenDue() {
  if (radarConfigured) {
    return;
  }
  uint32_t msSinceAttempt = millis() - radarLastAttemptMs;
  bool retryIsDue = (msSinceAttempt >= RADAR_RETRY_INTERVAL_MS);
  if (retryIsDue) {
    tryStartRadar();
  }
}

// ==== C4002 reports ====

// Returns the layout of the latest detection report, identified by its length, or nullptr
// when the length matches neither layout.
static const RadarReportLayout *findRadarReportLayout() {
  bool packedLayout = (radarLastReportDataLength == RADAR_REPORT_PACKED_LENGTH);
  bool alignedLayout = (radarLastReportDataLength == RADAR_REPORT_ALIGNED_LENGTH);
  if (packedLayout) {
    return &RADAR_REPORT_PACKED_LAYOUT;
  }
  if (alignedLayout) {
    return &RADAR_REPORT_ALIGNED_LAYOUT;
  }
  return nullptr;
}

// Reads one target of the latest report from its place in the layout; a target with energy 0
// is not in the report.
static RadarTarget readRadarTarget(uint8_t distanceIndex, uint8_t energyIndex) {
  RadarTarget target;
  target.distanceCm = readLittleEndianUint16(radarLastReportData, distanceIndex);
  target.energy = radarLastReportData[energyIndex];
  target.seen = (target.energy > 0);
  return target;
}

// Reads the motion and presence targets of the latest report. With an unknown report layout
// their distances can't be read, so the overall state stands in for them and both are placed
// at the edge of the sensor's range, where only the LED with the farthest trigger distance
// counts them.
static void readRadarTargets(uint8_t targetState, RadarTarget &motion, RadarTarget &presence) {
  const RadarReportLayout *layout = findRadarReportLayout();
  if (layout != nullptr) {
    motion = readRadarTarget(layout->motionDistanceIndex, layout->motionEnergyIndex);
    presence = readRadarTarget(layout->presenceDistanceIndex, layout->presenceEnergyIndex);
    return;
  }
  uint16_t sensorRangeCm = calculateSensorRangeCm();
  motion.seen = (targetState == eMotion);
  motion.distanceCm = sensorRangeCm;
  motion.energy = 0;
  presence.seen = (targetState == ePresence);
  presence.distanceCm = sensorRangeCm;
  presence.energy = 0;
}

// Handles a detection report: while the sensor reports anyone at all, each LED's zone is
// updated from the report's motion and presence targets. A report of no target changes
// nothing (its target fields may be left over); the zones empty through their off delays.
static void handleRadarTarget(uint8_t targetState) {
  radarTargetState = targetState;
  bool motionDetected = (targetState == eMotion);
  bool presenceDetected = (targetState == ePresence);
  bool targetDetected = motionDetected || presenceDetected;
  if (!targetDetected) {
    return;
  }
  RadarTarget motion;
  RadarTarget presence;
  readRadarTargets(targetState, motion, presence);
  for (uint8_t led = 0; led < LED_COUNT; led++) {
    handleZoneDetection(led, motion, presence);
  }
}

// Keeps the data bytes of a detection report for the status reply and the zones.
static void storeRadarReportData(uint16_t frameLength) {
  // the frame's data length counts the 4-byte data header, the data itself ends before the checksum
  uint16_t declaredDataLength = readLittleEndianUint16(radarFrameBuffer, RADAR_FRAME_DATA_LENGTH_INDEX);
  uint16_t reportDataLength = 0;
  if (declaredDataLength > RADAR_DATA_HEADER_LENGTH) {
    reportDataLength = declaredDataLength - RADAR_DATA_HEADER_LENGTH;
  }
  uint16_t bytesBeforeChecksum = frameLength - RADAR_FRAME_CHECKSUM_LENGTH;
  uint16_t dataBytesInFrame = bytesBeforeChecksum - RADAR_FRAME_DATA_INDEX;
  if (reportDataLength > dataBytesInFrame) {
    reportDataLength = dataBytesInFrame;
  }
  if (reportDataLength > RADAR_REPORT_DATA_MAX) {
    reportDataLength = RADAR_REPORT_DATA_MAX;
  }
  radarLastReportDataLength = (uint8_t)reportDataLength;
  memcpy(radarLastReportData, &radarFrameBuffer[RADAR_FRAME_DATA_INDEX], radarLastReportDataLength);
  radarLastReportMs = millis();
  radarHasReport = true;
}

// Validates a complete frame and acts on detection reports; other frames are ignored.
static void processRadarFrame() {
  uint16_t frameLength = radarFrameExpectedLength;
  // the checksum covers every byte before it
  uint16_t checksumIndex = frameLength - RADAR_FRAME_CHECKSUM_LENGTH;
  uint16_t calculatedChecksum = sumBytes(radarFrameBuffer, checksumIndex);
  uint16_t receivedChecksum = readLittleEndianUint16(radarFrameBuffer, checksumIndex);
  bool checksumMatches = (calculatedChecksum == receivedChecksum);
  if (!checksumMatches) {
    radarFramesBadChecksum = radarFramesBadChecksum + 1;
    return;
  }
  radarFramesValid = radarFramesValid + 1;
  // only detection-result notifications carry the target state
  uint8_t frameType = radarFrameBuffer[RADAR_FRAME_TYPE_INDEX];
  uint8_t frameCommand = radarFrameBuffer[RADAR_FRAME_COMMAND_INDEX];
  bool isNotification = (frameType == FRAME_TYPE_NOTIFICATION);
  bool isDetectionResult = (frameCommand == NOTE_RESULT_CMD);
  bool isDetectionReport = isNotification && isDetectionResult;
  if (!isDetectionReport) {
    return;
  }
  bool longEnough = (frameLength >= RADAR_REPORT_MIN_LENGTH);
  if (!longEnough) {
    return;
  }
  storeRadarReportData(frameLength);
  uint8_t targetState = radarFrameBuffer[RADAR_FRAME_DATA_INDEX];
  handleRadarTarget(targetState);
}

// Feeds one received byte into the frame parser: syncs on the 4-byte header, reads the frame
// length, and processes the frame once it is complete. Corrupt lengths restart the search.
static void processRadarByte(uint8_t receivedByte) {
  bool readingHeader = (radarFrameReceived < RADAR_FRAME_HEADER_LENGTH);
  if (readingHeader) {
    uint8_t expectedByte = RADAR_FRAME_HEADER[radarFrameReceived];
    bool headerContinues = (receivedByte == expectedByte);
    bool headerRestarts = (receivedByte == RADAR_FRAME_HEADER[0]);
    if (headerContinues) {
      radarFrameBuffer[radarFrameReceived] = receivedByte;
      radarFrameReceived = radarFrameReceived + 1;
    } else if (headerRestarts) {
      radarFrameBuffer[0] = receivedByte;
      radarFrameReceived = 1;
    } else {
      resetRadarFrameParser();
    }
    return;
  }
  // bounds guard: a frame never outgrows the buffer, its length is checked below
  bool bufferFull = (radarFrameReceived >= RADAR_FRAME_MAX);
  if (bufferFull) {
    resetRadarFrameParser();
    return;
  }
  radarFrameBuffer[radarFrameReceived] = receivedByte;
  radarFrameReceived = radarFrameReceived + 1;
  bool lengthFieldComplete = (radarFrameReceived == RADAR_FRAME_LENGTH_FIELD_END);
  if (lengthFieldComplete) {
    radarFrameExpectedLength = readLittleEndianUint16(radarFrameBuffer, RADAR_FRAME_LENGTH_INDEX);
    bool lengthTooShort = (radarFrameExpectedLength < RADAR_FRAME_MIN_LENGTH);
    bool lengthTooLong = (radarFrameExpectedLength > RADAR_FRAME_MAX);
    if (lengthTooShort || lengthTooLong) {
      resetRadarFrameParser(); // corrupt length, resync
    }
    return;
  }
  bool pastLengthField = (radarFrameReceived > RADAR_FRAME_LENGTH_FIELD_END);
  bool allBytesReceived = (radarFrameReceived >= radarFrameExpectedLength);
  bool frameComplete = pastLengthField && allBytesReceived;
  if (frameComplete) {
    processRadarFrame();
    resetRadarFrameParser();
  }
}

// Non-blocking reader for the sensor's report frames, limited to RADAR_READ_BYTES_PER_LOOP
// bytes per superloop pass so the rest of the loop keeps running.
void readRadar() {
  for (uint8_t bytesRead = 0; bytesRead < RADAR_READ_BYTES_PER_LOOP; bytesRead++) {
    int bytesWaiting = Serial1.available();
    if (bytesWaiting <= 0) {
      break;
    }
    int receivedValue = Serial1.read();
    uint8_t receivedByte = (uint8_t)receivedValue;
    processRadarByte(receivedByte);
  }
}

// ==== status reply sections ====

// Returns names[index], or the fallback when the index is outside the table.
static const char *lookupName(const char *const names[], uint8_t nameCount, uint8_t index, const char *fallback) {
  bool inTable = (index < nameCount);
  if (!inTable) {
    return fallback;
  }
  return names[index];
}

// Returns a readable name for a sensitivity (threshold group).
static const char *sensitivityName(uint8_t thresholdGroup) {
  return lookupName(SENSITIVITY_NAMES, SENSITIVITY_NAME_COUNT, thresholdGroup, "read failed");
}

// Returns a readable name for a sensor indicator LED mode.
static const char *ledModeName(eLedMode_t ledMode) {
  if (ledMode == eLedOn) {
    return "on";
  }
  if (ledMode == eLedOff) {
    return "off";
  }
  return "?";
}

// Appends the target distances and energies, and the motion target's speed, from the latest
// report, decoded with the given layout.
static void appendRadarReadings(const RadarReportLayout &layout) {
  uint16_t presenceDistanceCm = readLittleEndianUint16(radarLastReportData, layout.presenceDistanceIndex);
  uint8_t presenceEnergy = radarLastReportData[layout.presenceEnergyIndex];
  uint16_t motionDistanceCm = readLittleEndianUint16(radarLastReportData, layout.motionDistanceIndex);
  uint16_t motionSpeedBits = readLittleEndianUint16(radarLastReportData, layout.motionSpeedIndex);
  int16_t motionSpeedCmPerSecond = (int16_t)motionSpeedBits;
  uint8_t motionEnergy = radarLastReportData[layout.motionEnergyIndex];
  appendBodyField("presence target:", "%u cm, energy %u\n", presenceDistanceCm, presenceEnergy);
  appendBodyField("motion target:", "%u cm, energy %u, speed %d cm/s\n",
                  motionDistanceCm, motionEnergy, motionSpeedCmPerSecond);
}

// Appends the sensor's state, report counters, current target and latest readings.
void appendRadarSensorStatus(uint32_t nowMs) {
  const char *sensorDescription = "not answering yet, retrying";
  if (radarConfigured) {
    sensorDescription = "configured";
  }
  appendBodyField("sensor:", "%s\n", sensorDescription);
  unsigned long framesValid = radarFramesValid;
  unsigned long framesBadChecksum = radarFramesBadChecksum;
  if (radarHasReport) {
    uint32_t reportAgeMs = nowMs - radarLastReportMs;
    uint32_t ageWholeSeconds = reportAgeMs / MS_PER_SECOND;
    uint32_t ageRemainderMs = reportAgeMs % MS_PER_SECOND;
    uint32_t ageTenths = ageRemainderMs / MS_PER_TENTH_SECOND;
    appendBodyField("reports:", "%lu ok, %lu bad checksum, last %lu.%lus ago\n",
                    framesValid, framesBadChecksum, (unsigned long)ageWholeSeconds, (unsigned long)ageTenths);
  } else {
    appendBodyField("reports:", "%lu ok, %lu bad checksum, no detection report yet\n",
                    framesValid, framesBadChecksum);
  }
  const char *currentTargetName = lookupName(TARGET_NAMES, TARGET_NAME_COUNT, radarTargetState, "unknown");
  appendBodyField("target:", "%s (%u)\n", currentTargetName, radarTargetState);
  const RadarReportLayout *layout = findRadarReportLayout();
  if (layout != nullptr) {
    appendRadarReadings(*layout);
  } else if (radarHasReport) {
    appendBodyField("readings:", "unknown report layout (%u data bytes)\n", radarLastReportDataLength);
  }
}

// Appends the fixed configuration sent to the sensor at boot.
void appendFixedRadarConfiguration() {
  uint8_t reportPeriodWholeSeconds = RADAR_REPORT_PERIOD / TENTHS_PER_SECOND;
  uint8_t reportPeriodTenths = RADAR_REPORT_PERIOD % TENTHS_PER_SECOND;
  const char *motionSensitivityName = sensitivityName(RADAR_MOTION_SENSITIVITY);
  const char *presenceSensitivityName = sensitivityName(RADAR_PRESENCE_SENSITIVITY);
  appendBody("fixed configuration:\n");
  appendBodyField("  report period:", "%u.%u s\n", reportPeriodWholeSeconds, reportPeriodTenths);
  const char *resolutionName = "80 cm gates";
  if (RADAR_RESOLUTION == eResolution20Cm) {
    resolutionName = "20 cm gates";
  }
  appendBodyField("  resolution:", "%s\n", resolutionName);
  appendBodyField("  disappear delay:", "%u s\n", RADAR_DISAPPEAR_DELAY_S);
  appendBodyField("  motion sens.:", "%s\n", motionSensitivityName);
  appendBodyField("  presence sens.:", "%s", presenceSensitivityName);
}

// Appends what the sensor itself holds, read back with its reports paused so the replies
// aren't mixed with reports. Each setting is read on its own, which leaves the light
// sensor's threshold unread.
void appendSensorReadBack() {
  appendBody("\nread from C4002:\n");
  bool paused = configureRadarSetting(RADAR_SETTING_REPORTS_PAUSED);
  if (!paused) {
    appendBody("  sensor did not respond");
    return;
  }
  sDetectRange_t detectRange = radarSensor.getDetectRange();
  uint16_t disappearDelaySeconds = radarSensor.getTargetDisappearDelay();
  eThreshGroup_t motionSensitivity = radarSensor.getSensitivity(eMotionDistGate);
  eThreshGroup_t presenceSensitivity = radarSensor.getSensitivity(ePresenceDistGate);
  eResolutionMode_t resolutionMode = radarSensor.getResolutionMode();
  eOutpinMode_t outPinMode = radarSensor.getOutPinMode();
  sLedStatus_t ledStatus = radarSensor.getLedStatus();
  configureRadarSetting(RADAR_SETTING_REPORTS_RESUMED);
  const char *resolutionName = "80 cm gates";
  if (resolutionMode == eResolution20Cm) {
    resolutionName = "20 cm gates";
  }
  const char *motionSensitivityName = sensitivityName(motionSensitivity);
  const char *presenceSensitivityName = sensitivityName(presenceSensitivity);
  const char *runLedName = ledModeName(ledStatus.runLed);
  const char *outLedName = ledModeName(ledStatus.outLed);
  unsigned int outPinModeNumber = (unsigned int)outPinMode;
  appendBodyField("  detect range:", "%u-%u cm\n", detectRange.closest, detectRange.farthest);
  appendBodyField("  disappear delay:", "%u s\n", disappearDelaySeconds);
  appendBodyField("  motion sens.:", "%s\n", motionSensitivityName);
  appendBodyField("  presence sens.:", "%s\n", presenceSensitivityName);
  appendBodyField("  resolution:", "%s\n", resolutionName);
  appendBodyField("  OUT pin mode:", "%u\n", outPinModeNumber);
  appendBodyField("  LEDs:", "run %s, out %s", runLedName, outLedName);
}
