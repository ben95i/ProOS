///////////////////////////////
// Integrated Amp Controller //
// by Ben Provenzano III //////
///////////////////////////////

// shared libraries
#include <Wire.h>
#include <Encoder.h>

// millisecond timer: set() its interval, start() it, then poll done() from loop()
// done() answers true from the moment the interval has passed until the next start() or stop()
// example: blinkTimer.set(250); blinkTimer.start(); if (blinkTimer.done()) { ... }
class MillisTimer {
  public:
    // set the interval in (ms), used by a running timer at once
    void set(uint32_t newIntervalMs) {
      intervalMs = newIntervalMs;
    }
    // start timing from now (also restarts a running timer)
    void start() {
      startMillis = millis();
      isRunning = 1;
    }
    // stop the timer, done() answers false until the next start()
    void stop() {
      isRunning = 0;
    }
    // true once a started timer's interval has passed
    bool done() {
      if (isRunning == 0) {
        return 0;
      }
      // unsigned subtraction stays correct when millis() rolls over
      uint32_t elapsedMs = millis() - startMillis;
      bool intervalPassed = (elapsedMs >= intervalMs);
      return intervalPassed;
    }
  private:
    uint32_t intervalMs = 0; // interval in (ms)
    uint32_t startMillis = 0; // millis() when last started
    bool isRunning = 0;
};

// common resources
bool powerState = 0;
bool powerChanged = 0;
uint8_t debounceDelay = 75; // button debounce in (ms)
const char nullTrm = '\0'; // null terminator

// serial resources
#define serialBaudRate 9600
const uint8_t maxMessage = 16;
const uint8_t cmdRegLen = 2; // register length (99***)
const uint8_t cmdDatLen = 3; // data length (**999)
const char serialDataStart = '<';
const char serialDataEnd = '>';
const char respDelimiter = '|';
uint16_t serialCurPos = 0;
bool serialReading = 0;
bool serialMsgEnd = 0;
char serialMessageIn[maxMessage + 1];
char serialMessageOut[maxMessage + 1];

// queued serial requests resources
// a request that arrives during a power on/off is answered at once, then run in order once it is done
const uint8_t maxQueuedRequests = 4;
uint8_t queuedRegisters[maxQueuedRequests];
uint16_t queuedData[maxQueuedRequests];
uint8_t queuedRequestCount = 0;

// GPIO pins
#define ampPowerPin            12
#define inputBtnPin            7
#define inputIRPin             6
#define powerBtnPin            5
#define muteBtnPin             4
#define inputEncPinA           3
#define inputEncPinB           2

// power control resources
bool runPowerAction = 0;
uint8_t powerOnInput = 0; // input the next power on selects, set by setPowerOn()

// power lockout resources
// one power on/off is started per lockout time, by the power button or a serial request
// a serial request in the lockout is dropped, a press of the power button blinks the LED
MillisTimer powerLockoutTimer;
const uint32_t powerLockoutMs = 5000; // lockout time in (ms), from the start of a power on/off
bool powerLockedOut = 0; // a power on/off was started within the lockout time
const uint32_t lockoutBlinkMs = 100; // LED on and off time of the lockout blinks in (ms)
uint8_t lastPowerButton = 1;
uint8_t powerButton = 0;
uint32_t powerButtonMillis;

// input control resources
uint8_t selectedInput = 0;
uint8_t defaultInput = 2; // optical #A
const uint8_t coaxialInput = 3; // coaxial digital input
uint8_t lastInputButton = 1;
uint8_t inputButton = 0;
uint32_t inputButtonMillis;

// front panel LED resources
MillisTimer frntLEDTimer;
uint32_t frntLEDSpeed = 0;
uint16_t frontLEDCycles = 0;
bool frntLEDKeepBlink = 0;
bool frntLEDState = 0;
bool blinkLEDdone = 0;

// MCP23008 resources
#define analogRelayPin         0     // Aux-In Relay (active-high) 
#define trigger1Pin            1     // Trigger R (active-low) 
#define trigger2Pin            2     // Trigger L (active-low)
#define powerLEDPin            3     // Power LED (active-high) 
#define digitalS0Pin           5     // 74HC4052 (S0)
#define digitalS1Pin           6     // 74HC4052 (S1) 
#define muteLockPin            7     // Mute Lock (active-high)
#define MCP23_ADDR             0x27  //  MCP's I2C address
#define MCP23_DDR_A            0x00  //  data direction register A
#define MCP23_POL_A            0x01  //  input polarity A
#define MCP23_IOCR             0x05  //  IO control register
#define MCP23_PUR_A            0x06  //  pull-up resistors A
#define MCP23_GPIO_A           0x09  //  general purpose IO A
#define MCP23_IOCR_OUT         0x00  //  sets all pins as outputs
#define MCP23_IOCR_SEQOP       0x20  //  sequential operation mode bit.
#define MCP23_IOCR_DISSLW      0x10  //  slew rate control bit for SDA output.
#define MCP23_IOCR_ODR         0x04  //  sets the INT pin as an open-drain output.
#define MCP23_IOCR_INTPOL      0x02  //  polarity of the INT output pin.
const uint32_t i2cTimeoutUs = 25000; // longest wait on the I2C bus in (us), the bus is reset after it
uint8_t mcpState = 0x0;

// PGA2311 resources
#define volumeClockPin         9     // clock pin for volume control
#define volumeDataPin          8     // data pin for volume control
#define volumeSelectPin        10    // select pin for volume control
#define volumeMutePin          11    // mute pin for the volume control  
#define maxVolume              192   // maximum PGA volume (192 is 0 dB -- no gain)
#define minVolume              4

// non-blocking volume fade resources
MillisTimer volTimer;
bool isVolumeFading = 0;
uint8_t fadeTargetVol = 0;
uint8_t pgaVolume = 0; // level the PGA is set to now, kept by setVolume()
uint8_t fadeDiff = 0;
bool fadeDirectionUp = 0;
const uint32_t fadeDelayMs = 25; // delay between volume steps in (ms)

// volume control resources
uint8_t channelVolume = 0;
uint8_t defaultVolume = 130;
bool isMuted = 0;
uint8_t lastMuteButton = 1;
uint8_t muteButton = 0;
uint32_t muteButtonMillis;

// volume encoder resources
Encoder volumeEncoder(inputEncPinB, inputEncPinA);
const uint8_t encDebounceDelay = 10; // encoder debounce in (ms)
uint32_t encoderMillis;
int32_t oldVolEncPos = 0;

/// initialization ///
void setup() {
  // MCP23008 initialization
  Wire.begin();
  // give up on a stuck I2C bus and reset it, rather than wait on it forever
  Wire.setWireTimeout(i2cTimeoutUs, true);
  Wire.beginTransmission(MCP23_ADDR);
  Wire.write(MCP23_DDR_A);
  Wire.write(MCP23_IOCR_OUT);
  Wire.endTransmission();
  // set trigger pin states
  writeMCP(trigger1Pin, LOW);
  writeMCP(trigger2Pin, LOW);
  // GPO initialization
  pinMode(LED_BUILTIN, OUTPUT);  
  digitalWrite(LED_BUILTIN, HIGH);
  pinMode(ampPowerPin, OUTPUT);
  digitalWrite(ampPowerPin, LOW); 
  // GPI initialization
  pinMode(powerBtnPin, INPUT);
  pinMode(muteBtnPin, INPUT);
  pinMode(inputBtnPin, INPUT);
  // PGA volume logic
  pinMode(volumeMutePin, OUTPUT);
  digitalWrite(volumeMutePin, HIGH);           
  pinMode(volumeSelectPin, OUTPUT);
  pinMode(volumeClockPin, OUTPUT);
  pinMode(volumeDataPin, OUTPUT);
  digitalWrite(volumeSelectPin, HIGH);
  digitalWrite(volumeClockPin, HIGH);
  digitalWrite(volumeDataPin, HIGH);  
  // PGA initialization
  delay(250);
  setVolume(0);
  delay(800);
  // set default volume
  channelVolume = defaultVolume;
  // start serial ports
  Serial.begin(serialBaudRate);
  serialMessageIn[0] = nullTrm;
  serialMessageOut[0] = nullTrm;
  delay(500);
  digitalWrite(LED_BUILTIN, LOW);
}

void writeMCP(uint8_t outputPin, bool pinState) {
  if (outputPin > 7) {
    return;
  }
  bitWrite(mcpState, outputPin, pinState);
  Wire.beginTransmission(MCP23_ADDR);
  Wire.write(MCP23_GPIO_A);
  Wire.write(mcpState);
  Wire.endTransmission();
}

void volWriteByte(uint8_t byteOut) {
  for (uint8_t i=0; i<8; i++) {
    digitalWrite(volumeClockPin, LOW);
    if (0x80 & byteOut) {
      digitalWrite(volumeDataPin, HIGH);
    } else {
      digitalWrite(volumeDataPin, LOW);
    } 
    digitalWrite(volumeClockPin, HIGH);
    digitalWrite(volumeClockPin, LOW);
    byteOut<<=1;
  }
}
 
/* set PGA2311's volume */
void setVolume(long _intvol){
   uint8_t _vol = 0;
   if (_intvol > maxVolume) {
     _vol = maxVolume;
   }
   else if (_intvol < 0) {
     _vol = 0;
   } else {
     _vol = (uint8_t)_intvol;
   }
   // remember the level the PGA is set to
   pgaVolume = _vol;
   digitalWrite(volumeSelectPin, LOW);
   volWriteByte(_vol); // Right        
   volWriteByte(_vol); // Left
   digitalWrite(volumeSelectPin, HIGH);    
   digitalWrite(volumeClockPin, HIGH);
   digitalWrite(volumeDataPin, HIGH);
}

// aim the fade at a new level, from the level the PGA is at now
// nothing is left to fade when the PGA is at that level already
void setFadeTarget(uint8_t targetVolume) {
  fadeTargetVol = targetVolume;
  if (fadeTargetVol > pgaVolume) {
    fadeDirectionUp = 1;
  } else {
    fadeDirectionUp = 0;
  }
  if (fadeTargetVol == pgaVolume) {
    isVolumeFading = 0;
  } else {
    isVolumeFading = 1;
  }
}

// fade the PGA to endVolume, at the step size that takes volumeSteps steps from startVolume
// the fade starts from the level the PGA is at now, which is not startVolume when a fade was interrupted
// example: scaleVolume(0, 130, 50) fades up to 130 in steps of 2
void scaleVolume(uint8_t startVolume, uint8_t endVolume, uint8_t volumeSteps){
  if (startVolume == endVolume) {
    return;
  }
  // Calculate the step size
  uint8_t stepSize = 0;
  if (endVolume > startVolume) {
    stepSize = (endVolume - startVolume) / volumeSteps;
  } else {
    stepSize = (startVolume - endVolume) / volumeSteps;
  }
  // Protect against a non-event
  if (stepSize == 0) {
    stepSize = 1;
  }
  // a fade already running keeps its step size when that is the larger one
  if (isVolumeFading == 1 && fadeDiff > stepSize) {
    stepSize = fadeDiff;
  }
  fadeDiff = stepSize;
  // Kick off the fading process
  setFadeTarget(endVolume);
  if (isVolumeFading == 1) {
    volTimer.set(fadeDelayMs);
    volTimer.start();
  }
}

void volumeUp(uint8_t _volumeStep) {
  if (isMuted == 0 && channelVolume < maxVolume) {
    uint8_t previousVolume = channelVolume;
    channelVolume = min(channelVolume + _volumeStep, maxVolume);
    scaleVolume(previousVolume, channelVolume, _volumeStep);
  }
}

void volumeDown(uint8_t _volumeStep) {
  if (isMuted == 0 && channelVolume > minVolume) {
    uint8_t previousVolume = channelVolume;
    channelVolume = (channelVolume > _volumeStep + minVolume) ? (channelVolume - _volumeStep) : minVolume;
    scaleVolume(previousVolume, channelVolume, _volumeStep);
  }
}

void handleVolumeFade() {
  if (isVolumeFading == 1) {
    if (volTimer.done()) {
      if (fadeDirectionUp == 1) {
        // Stepping UP
        if ((pgaVolume + fadeDiff) >= fadeTargetVol) {
          pgaVolume = fadeTargetVol;
          isVolumeFading = 0; // Target reached, stop fading
        } else {
          pgaVolume += fadeDiff;
        }
      } else {
        // Stepping DOWN
        if (pgaVolume <= (fadeTargetVol + fadeDiff)) { 
          pgaVolume = fadeTargetVol;
          isVolumeFading = 0; // Target reached, stop fading
        } else {
          pgaVolume -= fadeDiff;
        }
      }
      // Update the hardware PGA chip
      setVolume(pgaVolume);
      // if not done restart the timer for the next 25ms step
      if (isVolumeFading == 1) {
        volTimer.start();
      }
    }
  }
}

void volumeMute() {
  // mute toggle
  if (isMuted == 0) {
    // blink LED continously
    setBlinkFrontLED(600,0,1);    
    // mute
    isMuted = 1;
    scaleVolume(channelVolume, 0, 35);
  } else {
    // disable blinking LED
    disableFntLEDBlink(); 
    // un-mute
    isMuted = 0;
    scaleVolume(0, channelVolume, 40);
  }
}

void audioInput(uint8_t _input) {
  if (_input == 0) {
    // disconnect all inputs
    writeMCP(digitalS1Pin, HIGH);
    writeMCP(digitalS0Pin, HIGH);
    writeMCP(analogRelayPin, LOW);
    writeMCP(muteLockPin, LOW);
  }
  if (_input == 1) {
    // optical #1 input
    writeMCP(digitalS1Pin, LOW);
    writeMCP(digitalS0Pin, HIGH);
    // DAC analog input
    writeMCP(analogRelayPin, LOW);
    // enable DAC mute logic
    writeMCP(muteLockPin, LOW);
  }
  if (_input == 2) {
    // optical #2 input
    writeMCP(digitalS1Pin, HIGH); 
    writeMCP(digitalS0Pin, HIGH);
    // DAC analog input
    writeMCP(analogRelayPin, LOW);
    // enable DAC mute logic
    writeMCP(muteLockPin, LOW);
  }
  if (_input == 3) {
    // coaxial digital input
    writeMCP(digitalS1Pin, HIGH); 
    writeMCP(digitalS0Pin, LOW);  
    // DAC analog input
    writeMCP(analogRelayPin, LOW);
    // enable DAC mute logic
    writeMCP(muteLockPin, LOW);
  }
  if (_input == 4) {
    // aux analog input
    writeMCP(analogRelayPin, HIGH);
    // disable DAC mute logic
    writeMCP(muteLockPin, HIGH);
  }
  selectedInput = _input;
}

// cycle thru audio inputs
void cycleThruInputs() {
  if (selectedInput != 0) {
    uint8_t _input = selectedInput + 1;
    uint8_t _maxInputRange = 4;
    uint8_t _minInputRange = 1;
    if ((_input > _maxInputRange) || (_input < _minInputRange)) {
      _input = _minInputRange;
    }
    setBlinkFrontLED(300, 1, 0);
    audioInput(_input);
  }
}

void writeVolumeStatus() {
  if (powerState == 0) {
    writeSerialMessage(-1); // when off 
    return;
  }
  if (isMuted == 1) {
    writeSerialMessage(0); // when muted
    return;
  }
  writeSerialMessage(channelVolume);
}

void writeSerialMessage(int16_t value) {
  snprintf(serialMessageOut, maxMessage, "%d", value);
}

// set power states
// the power on selects _input: setPowerOn(defaultInput) or setPowerOn(coaxialInput)
void setPowerOn(uint8_t _input) {
  if (powerState == 0) {
    // input selected by the power on logic
    powerOnInput = _input;
    // turn-on system
    powerChanged = 1;
    powerState = 1; 
    startPowerLockout();
  }
}
void setPowerOff() {
  if (powerState == 1) {
    // turn-off system
    powerChanged = 1;
    powerState = 0;
    startPowerLockout();
  }
}

// start the lockout time, in which no other power on/off is started
void startPowerLockout() {
  powerLockedOut = 1;
  powerLockoutTimer.set(powerLockoutMs);
  powerLockoutTimer.start();
}

// end the lockout once its time has passed
void updatePowerLockout() {
  if (powerLockedOut == 0) {
    return;
  }
  if (powerLockoutTimer.done()) {
    powerLockoutTimer.stop();
    powerLockedOut = 0;
  }
}

// blink the LED rapidly three times: the power button was pressed in the lockout
// the LED ends as it was, on while powered on and off while powered off
// a muted amp keeps its mute blink, and is not blinked
void blinkPowerLockout() {
  if (powerState == 1 && isMuted == 1) {
    return;
  }
  if (powerState == 1) {
    setBlinkFrontLED(lockoutBlinkMs, 5, 0);
  } else {
    setBlinkFrontLED(lockoutBlinkMs, 4, 0);
  }
}

// true from the moment a power on/off is asked for until its power logic has run
bool isPowerChanging() {
  if (powerChanged == 1) {
    return 1;
  }
  if (runPowerAction == 1) {
    return 1;
  }
  return 0;
}

// run a serial request to turn the power on (at _input) or off
// a request that would change nothing does nothing, and one in the lockout is dropped
// example: requestPowerState(1, coaxialInput) powers on at the coaxial input
void requestPowerState(bool wantedState, uint8_t _input) {
  if (powerState == wantedState) {
    return;
  }
  if (powerLockedOut == 1) {
    return;
  }
  if (wantedState == 1) {
    setPowerOn(_input);
  } else {
    setPowerOff();
  }
}

// true for a request that changes the power state, the input or the volume
// status requests and the triggers are never queued
bool isQueuedRequestType(uint8_t _register, uint16_t _ctldata) {
  if (_register == 1) {
    // power on (01001), power off (01002) and power on to coaxial (01003)
    if (_ctldata >= 1 && _ctldata <= 3) {
      return 1;
    }
    return 0;
  }
  // input select and volume select
  if (_register == 2 || _register == 3) {
    return 1;
  }
  return 0;
}

// true when a request has to wait: a power on/off is under way, or older requests still wait
bool requestMustWait(uint8_t _register, uint16_t _ctldata) {
  if (isQueuedRequestType(_register, _ctldata) == 0) {
    return 0;
  }
  if (isPowerChanging() == 1) {
    return 1;
  }
  if (queuedRequestCount > 0) {
    return 1;
  }
  return 0;
}

// store a request at the end of the queue, a full queue drops it
void queueRequest(uint8_t _register, uint16_t _ctldata) {
  if (queuedRequestCount >= maxQueuedRequests) {
    Serial.print("*QUEUE FULL!*");
    return;
  }
  queuedRegisters[queuedRequestCount] = _register;
  queuedData[queuedRequestCount] = _ctldata;
  queuedRequestCount++;
}

// run the oldest queued request, one per loop, once no power on/off is under way
// a queued power request starts the next power on/off, and the rest wait for that one too
void runQueuedRequests() {
  if (queuedRequestCount == 0) {
    return;
  }
  if (isPowerChanging() == 1) {
    return;
  }
  uint8_t _register = queuedRegisters[0];
  uint16_t _ctldata = queuedData[0];
  // move the waiting requests up one place
  for(uint8_t _idx = 1; _idx < queuedRequestCount; _idx++) {
    queuedRegisters[_idx - 1] = queuedRegisters[_idx];
    queuedData[_idx - 1] = queuedData[_idx];
  }
  queuedRequestCount--;
  remoteFunctions(_register, _ctldata);
  // its reply was sent when it was queued
  serialMessageOut[0] = nullTrm;
}

// RS-232 control functions
void remoteFunctions(uint8_t _register, uint16_t _ctldata) {
  // process register
  switch (_register) {
  // power select
  case 1:
    // power on amp to default input (01001)
    if (_ctldata == 1) {
      requestPowerState(1, defaultInput);
    }
    // power off amplifier (01002)
    if (_ctldata == 2) { 
      requestPowerState(0, defaultInput);
    }
    // power on amp to coaxial input (01003)
    if (_ctldata == 3) {
      requestPowerState(1, coaxialInput);
    }
    // power status (01005)
    if (_ctldata == 5) {
      writeSerialMessage(powerState);
    }
    // input status (01006)
    if (_ctldata == 6) {
      if (powerState == 0) {
        writeSerialMessage(0); // when off
      } else {
        writeSerialMessage(selectedInput);
      }
    }
    // volume status (01007)
    if (_ctldata == 7) {
      writeVolumeStatus();
    }
    // trigger R on (01008)
    if (_ctldata == 8) { 
      writeMCP(trigger1Pin, LOW);
    }
    // trigger R off (01009)    
    if (_ctldata == 9) {
      writeMCP(trigger1Pin, HIGH);
    }
    // trigger L on (01010)
    if (_ctldata == 10) { 
      writeMCP(trigger2Pin, LOW);
    }
    // trigger L off (01011)    
    if (_ctldata == 11) {
      writeMCP(trigger2Pin, HIGH);
    }
    break;
  // input select
  case 2:
    if (powerState == 1) {
      if (isMuted == 0) {
        // optical in #1 (02001) 
        // optical in #2 (02002) 
        // coax input (02003)
        // aux input (02004) 
        if (_ctldata >= 1 && _ctldata <= 4) {
          setBlinkFrontLED(300,1,0);
          audioInput(_ctldata);
        }
      }
    }
    break;
  // volume select
  case 3:
    if (powerState == 1) {
      // mute toggle (03001) 
      if (_ctldata == 1) { 
        volumeMute();
        writeVolumeStatus();
      }
      if (isMuted == 0) {
        // volume up (03002) 
        if (_ctldata == 2) { 
          volumeUp(2);
          writeVolumeStatus();
        }
        // volume down (03003) 
        if (_ctldata == 3) { 
          volumeDown(2);
          writeVolumeStatus();
        }
      }
    }
    break;
  default:
    // blink LED when command invalid
    // not during a power on/off or while muted, which have their own blinks
    if (powerState == 1 && isPowerChanging() == 0 && isMuted == 0){
      setBlinkFrontLED(300,1,0);
    }
    break; 
  }
}

void serialProcess() {
  // read main serial port
  if (serialMsgEnd == 0) {
    if (Serial.available()) {
      processSerialData(Serial.read(), serialDataStart, serialDataEnd);
    }
  } else {
    // process serial data
    decodeMessage();
    writeSerial();
    serialMsgEnd = 0;
  }
}
 
void processSerialData(char rc, char startInd ,char endInd) {
  if (serialReading == 1) {
    // end-of-reading
    if (rc == endInd) {
      // terminate the string
      serialMessageIn[serialCurPos] = nullTrm;
      serialReading = 0;
      serialCurPos = 0;
      serialMsgEnd = 1;
    } else if (rc == startInd) {
      // a new message starts: the one before it lost its end, and is dropped
      serialCurPos = 0;
    } else {
      // store characters in buffer
      serialMessageIn[serialCurPos] = rc;
      serialCurPos++;
      // prevent overflow
      if (serialCurPos >= maxMessage) {
        serialCurPos = maxMessage - 1;
      }
    }
  } else {
    // start reading
    if (rc == startInd) {
      serialReading = 1;
      serialCurPos = 0;
      serialMsgEnd = 0;
    }
  }
}

void writeSerial() { 
  // write response back to computer
  digitalWrite(LED_BUILTIN, HIGH);
  Serial.print(respDelimiter);
  for(uint8_t _idx = 0; _idx < maxMessage; _idx++) {
    char _msgChr = serialMessageOut[_idx];
    if (_msgChr != nullTrm) {
      Serial.print(_msgChr); 
    } else {
      break;
    }
  }
  Serial.print(respDelimiter);
  Serial.print('\n'); // newline
  digitalWrite(LED_BUILTIN, LOW);
  // reset output buffer
  serialMessageOut[0] = nullTrm;
}

// decode serial message
void decodeMessage() {
 // count delimiters
  uint8_t _delims = 0;
  uint8_t _maxchars = 10;
  char _delimiter = ',';
  for(uint8_t _idx = 0; _idx < maxMessage; _idx++) {
    char _vchr = serialMessageIn[_idx];  
    if (_vchr == nullTrm) {
      break;
    }
    if (_vchr == _delimiter) {
      _delims++;
    }
  } 
  // exit when delimiters incorrect
  if (_delims < 2){
    Serial.print("*INVALID DELIMITERS!*");
    return;
  }
  // find first delimiter position
  uint8_t _linepos = 0;
  for(uint8_t _idx = 0; _idx < maxMessage; _idx++) {  
    char _vchr = serialMessageIn[_idx];  
    if (_vchr == nullTrm) {
      break;
    }
    if (_vchr == _delimiter) {
      // store index position
      _linepos = _idx;
      break;
    }
  }
  // loop through line characters 
  char _linebuffer[_maxchars + 1];
  uint8_t _linecount = 0;   
  for(uint8_t _idx = 0; _idx < _linepos; _idx++) {
    if (_linecount >= _maxchars) {
      break;
    } 
    // store in new array
    _linebuffer[_linecount] = serialMessageIn[_idx];
    _linecount++;
  } // terminate string
  _linebuffer[_linecount] = nullTrm;
  // convert to integer, store line value
  uint8_t controlData = atoi(_linebuffer); 
  // find second delimiter position
  uint8_t _count = 0;
  uint8_t _cmd2pos = 0; 
  for(uint8_t _idx = 0; _idx < maxMessage; _idx++) {
    char _vchr = serialMessageIn[_idx];
    if (_vchr == nullTrm) {
      break;
    }
    if (_vchr == _delimiter) {
      if (_count == 1) {
        // store pointer position
        _cmd2pos = _idx;
        break;
      }
      _count++;
    }
  }
  // process command data
  if (controlData == 9){
    processCmdData(_cmd2pos + 1);
  } else {
    Serial.print("*INVALID PREFIX!*");
  }
  digitalWrite(LED_BUILTIN, LOW);
}

// process register and command data
void processCmdData(uint8_t messageStart) {
  uint8_t _numcnt = 0;
  uint8_t _cmdlen = cmdRegLen + cmdDatLen;
  char _cmdarr[_cmdlen + 1];
  // extract control code from message
  for(uint8_t _idx = messageStart; _idx < maxMessage; _idx++) {
    char _curchar = serialMessageIn[_idx];
    if (_curchar == nullTrm) {
      break;
    }
    if (isDigit(_curchar) && _numcnt < _cmdlen) {
      _cmdarr[_numcnt] = _curchar;
      _numcnt++;
    }
  }
  _cmdarr[_numcnt] = nullTrm;
  // validate control code length
  if (_numcnt != _cmdlen) {
    Serial.print("*INVALID LENGTH!*");
    return;
  }
  // extract register select
  char _regarr[cmdRegLen + 1];
  uint8_t _regidx = 0;
  for(uint8_t _idx = 0; _idx < cmdRegLen; _idx++) {
    _regarr[_regidx] = _cmdarr[_idx];
    _regidx++;
  }
  _regarr[_regidx] = nullTrm;
  uint8_t _register = atoi(_regarr); 
  // extract control data
  char _datarr[cmdDatLen + 1];
  uint8_t _dataidx = 0;
  for(uint8_t _idx = (cmdDatLen - 1); _idx < _cmdlen; _idx++) {
    _datarr[_dataidx] = _cmdarr[_idx];
    _dataidx++;
  }
  _datarr[_dataidx] = nullTrm;
  uint16_t _ctldata = atoi(_datarr);
  // a request received during a power on/off waits in the queue
  if (requestMustWait(_register, _ctldata) == 1) {
    queueRequest(_register, _ctldata);
    return;
  }
  remoteFunctions(_register,_ctldata);
}

// read power button state
void readInputButton() {
  // read pin state
  uint8_t reading = digitalRead(inputBtnPin);
  // switch changed
  if (reading != lastInputButton) {
    // reset the debouncing timer
    inputButtonMillis = millis();
  }
  if ((millis() - inputButtonMillis) > debounceDelay) {
    if (reading != inputButton) {
      inputButton = reading;
      // input button was pressed
      if (inputButton == 0) { 
        cycleThruInputs();
      }
    }
  }
  lastInputButton = reading;
}

// read power button state
void readPowerButton() {
  // read pin state
  uint8_t reading = digitalRead(powerBtnPin);
  // switch changed
  if (reading != lastPowerButton) {
    // reset the debouncing timer
    powerButtonMillis = millis();
  }
  if ((millis() - powerButtonMillis) > debounceDelay) {
    if (reading != powerButton) {
      powerButton = reading;
      // power button was pressed
      if (powerButton == 0) {
        // ignored while a power on/off is under way
        if (isPowerChanging() == 0) {
          if (powerLockedOut == 1) {
            // pressed in the lockout: blink, the power stays as it is
            blinkPowerLockout();
          } else if (powerState == 0) {
            // toggle power state
            setPowerOn(defaultInput);
          } else {
            setPowerOff();
          }
        }
      }
    }
  }
  lastPowerButton = reading;
}

void readMuteButton() {
  // read pin state
  uint8_t reading = digitalRead(muteBtnPin);
  // switch changed
  if (reading != lastMuteButton) {
    // reset the debouncing timer
    muteButtonMillis = millis();
  }
  if ((millis() - muteButtonMillis) > debounceDelay) {
    if (reading != muteButton) {
      muteButton = reading;
      // mute button was pressed
      if (muteButton == 0) { 
        volumeMute();
      }
    }
  }
  lastMuteButton = reading;
}

void readVolumeEncoder() {
  int32_t volEncPosition = volumeEncoder.read() / 4;
  if (volEncPosition != oldVolEncPos) {
    if ((millis() - encoderMillis) > encDebounceDelay) {
      if (volEncPosition > oldVolEncPos) {
        directVolUp();
      } else {
        directVolDown();
      }
      oldVolEncPos = volEncPosition;
      encoderMillis = millis(); // reset the timer
    }
  }
}

// send the knob's new level to the PGA at once (no fade)
// while a fade runs only its target moves, so the level never jumps
void applyKnobVolume() {
  if (isVolumeFading == 1) {
    setFadeTarget(channelVolume);
  } else {
    setVolume(channelVolume);
  }
}

void directVolUp() {
  // volume up (no fade)
  if (channelVolume < maxVolume) {
    channelVolume++;
    applyKnobVolume();
  }
}

void directVolDown() {
  // volume down (no fade)
  if (channelVolume > minVolume) {
    channelVolume--;
    applyKnobVolume();
  }
}

// read front-panel buttons
void readButtonStates() {
  // the panel is read while powered on with no power on/off under way
  bool panelActive = 0;
  if (powerState == 1 && isPowerChanging() == 0) {
    panelActive = 1;
  }
  if (panelActive == 1 && isMuted == 0) { // not muted
    readVolumeEncoder();
    readInputButton();
  } else {
    syncVolumeEncoder();
  }
  if (panelActive == 1) {
    readMuteButton();
  }
}

// take the knob's position as it is now, so turns made while it is not read do nothing later
void syncVolumeEncoder() {
  oldVolEncPos = volumeEncoder.read() / 4;
}

void powerOnLogic() {
  // start from silence, whatever level the PGA was left at
  isVolumeFading = 0;
  setVolume(0);
  // set audio input
  audioInput(powerOnInput);
  // un-mute PGA
  digitalWrite(volumeMutePin, LOW);
  isMuted = 0;
  delay(200);
  // turn power amps on 
  digitalWrite(ampPowerPin, HIGH);   
  delay(100);
  // scale into the set volume
  scaleVolume(0, channelVolume, 50);
  // set power LED on
  frntLEDState = 1;
  writeMCP(powerLEDPin, frntLEDState);       
}

void powerOffLogic() {
  // stop any running LED timers
  disableFntLEDBlink();
  // mute system
  if (isMuted == 0) {
    scaleVolume(channelVolume, 0, 25);
    isMuted = 1;
  } // mute PGA
  digitalWrite(volumeMutePin, HIGH);  
  // disconnect inputs
  audioInput(0);
  delay(200);
  // turn power amps off 
  digitalWrite(ampPowerPin, LOW); 
  delay(100);
  // set power LED off
  frntLEDState = 0;
  writeMCP(powerLEDPin, frntLEDState);  
}

void afterBlinkActions() {
  // action after blinking done
  if (blinkLEDdone == 1) {
    blinkLEDdone = 0;
    // power state change actions
    if (runPowerAction == 1) {
      runPowerAction = 0;
      /// startup logic ///
      if (powerState == 1) {         
        powerOnLogic(); 
      }  
      /// shutdown logic ///      
      if (powerState == 0) {
        powerOffLogic();
      }
    }
  }
}

void restartFrontLED() {
  // re-start timer
  frntLEDTimer.set(frntLEDSpeed);
  frntLEDTimer.start();
}

void blinkFrontLED() {
  if (frntLEDTimer.done()) {
    // blink front-panel LED
    frntLEDState = !frntLEDState;    
    writeMCP(powerLEDPin, frntLEDState);
    if (frntLEDKeepBlink == 1) {
      // continous blinkmode
      restartFrontLED();
    } else {
      // x # of cycles mode
      if (frontLEDCycles == 0) {
        // stop timer
        frntLEDTimer.stop();
        frntLEDSpeed = 0;
        // trigger after blink actions     
        blinkLEDdone = 1;
      } else {
        // countdown cycles
        restartFrontLED();
        frontLEDCycles--; 
      }
    }
  }
}

void disableFntLEDBlink() {
  // stop timer
  frntLEDTimer.stop();
  // disable continous blinking
  frntLEDKeepBlink = 0;
  // re-enable power LED
  frntLEDState = 1;
  writeMCP(powerLEDPin, frntLEDState);
}

void setBlinkFrontLED(uint32_t _speed, uint32_t _cycles, bool _continous) {
  // _speed = delay (ms)
  // _cycles = # of blinks
  // * (even # LED stays on, odd # LED stays off)
  disableFntLEDBlink(); // reset LED timer
  if (_continous == 1) {
    frontLEDCycles = 1;
    frntLEDKeepBlink = 1;
  } else {
    frontLEDCycles = _cycles;
    frntLEDKeepBlink = 0;
  }
  frntLEDSpeed = _speed;
  frntLEDTimer.set(_speed);
  frntLEDTimer.start();
}

void setPowerState() {
  // power state changed actions  
  if (powerChanged == 1){
    powerChanged = 0;
    if (powerState == 1) {   
      // startup LED blinks
      setBlinkFrontLED(250,7,0);
    } else {       
      // shutdown LED blinks
      setBlinkFrontLED(250,5,0);
    }
    // run after blink actions
    runPowerAction = 1;
  }
}

void loop() {
  // non-blocking volume fades
  handleVolumeFade();
  // read serial port data
  serialProcess();  
  // read front-panel buttons
  readButtonStates();
  // read power button
  readPowerButton();
  // manage power state
  setPowerState();  
  // blink front-panel LED
  blinkFrontLED();
  // action after LED blinking
  afterBlinkActions();
  // end the power lockout
  updatePowerLockout();
  // run serial requests queued during a power on/off
  runQueuedRequests();
}
