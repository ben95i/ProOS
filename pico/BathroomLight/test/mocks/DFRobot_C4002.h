// =====================================================================================
// test/mocks/DFRobot_C4002.h
// Host stand-in for the DFRobot C4002 library: the types, constants and calls the firmware
// uses, answered by the simulated sensor in sim_hal.cpp, which records every call.
// =====================================================================================
#pragma once

#include <Arduino.h>

// report frame constants, as in the library
#define FRAME_HEADER1 0xFA
#define FRAME_HEADER2 0xF5
#define FRAME_HEADER3 0xAA
#define FRAME_HEADER4 0xA5
#define FRAME_TYPE_NOTIFICATION 0x04
#define NOTE_RESULT_CMD 0x60
#define C4002_ENABLE 1

typedef enum {
  eResolution80Cm = 0x00,
  eResolution20Cm = 0x01
} eResolutionMode_t;

typedef enum {
  eMotionDistGate = 0x00,
  ePresenceDistGate = 0x01
} eDistanceGateType_t;

typedef enum {
  eOutpinMode1 = 0x01,
  eOutpinMode2 = 0x02,
  eOutpinMode3 = 0x03,
  eOutpinModex = 0xFF
} eOutpinMode_t;

typedef enum {
  eNoTarget = 0,
  ePresence = 1,
  eMotion = 2
} eTargetState_t;

typedef enum {
  eLedOff = 0x00,
  eLedOn = 0x01,
  eLedKeep = 0xFF
} eLedMode_t;

typedef enum {
  eLowThreshGroup = 0x00,
  eMidThreshGroup = 0x01,
  eHighThreshGroup = 0x02,
  eCustomThreshGroup = 0x03
} eThreshGroup_t;

typedef struct {
  uint16_t closest;
  uint16_t farthest;
} sDetectRange_t;

typedef struct {
  eLedMode_t runLed;
  eLedMode_t outLed;
} sLedStatus_t;

class DFRobot_C4002 {
 public:
  DFRobot_C4002(HardwareSerial *serialPort, uint32_t baudRate);
  bool begin();
  bool setResolutionMode(eResolutionMode_t mode);
  bool setReportPeriod(uint8_t period);
  bool setLightThresh(float threshold);
  bool setSensitivity(eDistanceGateType_t gateType, eThreshGroup_t sensitivity);
  bool configureGate(eDistanceGateType_t gateType, uint8_t *gateStates);
  bool setDetectRange(uint16_t closest, uint16_t farthest);
  bool setTargetDisappearDelay(uint16_t delaySeconds);
  sDetectRange_t getDetectRange();
  uint16_t getTargetDisappearDelay();
  eThreshGroup_t getSensitivity(eDistanceGateType_t gateType);
  eResolutionMode_t getResolutionMode();
  eOutpinMode_t getOutPinMode();

 protected:
  sLedStatus_t getLedStatus();
};
