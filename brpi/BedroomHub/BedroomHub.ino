/*
 * -----------------
 * v1 - 03/24/2026
 * v2 - 06/20/2026
 * v3 - 07/26/2026 - dual external serial ports (ExtSerial1 / ExtSerial2)
 * v4 - 12/25/2026 - the DHT22 is read with interrupts left on and only while
 *                   the serial link is idle, so a reading never costs a command
 *                   or a response, and the first reading is taken at boot (once
 *                   the sensor has settled) rather than 30 seconds in; the DHT
 *                   driver (DHT_NonBlocking.h / .cpp) now lives in this file.
 *                   An external response is relayed to the main port as it
 *                   arrives; a button's command waits for a busy link instead
 *                   of being dropped, and its response stays off the main port;
 *                   a stalled partial command is abandoned. The serial protocol
 *                   on all three ports is unchanged
 * Bedroom Hub #1
 * -----------------
 */

// shared libraries
#include <SoftwareSerial.h>

// local libraries
#include "NeoTimer.h"

// general constants
const uint8_t buttonDebounce = 75; // in ms
const uint32_t buttonHoldTime = 1500; // in ms
const char nullTrm = '\0';

// power control I/O
#define PWR_IO_3   7 // YELLOW TIP (RING 5v)
#define PWR_IO_4   4 // WHITE TIP (RING 5v)

// toggle switch inputs
#define PWR_SWITCH_2 6 // BLUE TIP
#define PWR_SWITCH_1 5 // BLUE RING

// analog inputs
#define ADC_IN_1  A0 // RED TIP
#define ADC_IN_2  A1 // RED RING

// DHT humidity-temperature sensor
#define DHT_TYPE_11  0
#define DHT_TYPE_21  1
#define DHT_TYPE_22  2

// the driver's read states
#define DHT_IDLE                  0
#define DHT_BEGIN_MEASUREMENT     1
#define DHT_BEGIN_MEASUREMENT_2   2
#define DHT_DO_READING            3
#define DHT_COOLDOWN              4

// Number of milliseconds before a new sensor read may be initiated.
#define COOLDOWN_TIME  2000

// One DHT sensor on one pin, read without blocking the loop: poll
// measure() until it returns true, e.g.
//   DHT_nonblocking sensor(8, DHT_TYPE_22);
//   if (sensor.measure(&celsius, &humidity, linkIsIdle)) { ... }
class DHT_nonblocking
{
  public:
    DHT_nonblocking( uint8_t pin, uint8_t type );
    bool measure( float *temperature, float *humidity, bool allow_read = true );
    uint8_t dht_state;

  private:
    bool read_data( );
    bool read_nonblocking( bool allow_read );
    float read_temperature( ) const;
    float read_humidity( ) const;

    unsigned long dht_timestamp;
    uint8_t data[ 6 ];
    const uint8_t _pin, _type, _bit, _port;
    const uint32_t _maxcycles;

    uint32_t expect_pulse( bool level ) const;
};

#define DHT_SENSOR_TYPE DHT_TYPE_22
static const int PWR_IO_2 = 8; // GREEN TIP (RING 5v)
const unsigned long DHT_SAMPLE_DELAY = 30000ul; // 30-seconds
// the sensor gives no valid data for its first second or two after power-up,
// so the first reading at boot starts this long (in ms) after the hub does
const unsigned long DHT_STARTUP_DELAY = 2000ul;
DHT_nonblocking DHT_SENSOR(PWR_IO_2, DHT_SENSOR_TYPE);

// state tracking
bool powerButton_1Last = 0;
bool powerButton_1State = 0;
uint32_t powerButton_1Millis;
bool powerButton_2Last = 0;
bool powerButton_2State = 0;
uint32_t powerButton_2Millis;
bool powerButton_3Last = 1;
bool powerButton_3State = 1;
uint32_t powerButton_3Millis;
float dhtHumidity = 0.0;
float dhtTemp = 0.0;
bool dhtDataValid = false;
// local (button) commands waiting for an idle serial link, 1 = waiting
bool lampTogglePending = 0;
bool macsTogglePending = 0;
bool retropiTogglePending = 0;

// serial resources
#define serialBaudRate 9600
#define EXT1_TX_PIN 11 // 232-TX TIP  (external port #1)
#define EXT1_RX_PIN 10 // 232-RX RING (external port #1)
#define EXT2_TX_PIN 2  // 232-TX      (external port #2)
#define EXT2_RX_PIN 9  // 232-RX      (external port #2)
SoftwareSerial ExtSerial1(EXT1_RX_PIN, EXT1_TX_PIN);
SoftwareSerial ExtSerial2(EXT2_RX_PIN, EXT2_TX_PIN);
// NOTE: SoftwareSerial can only RECEIVE on one port at a time. The pointer
// below tracks which external port is currently selected; routeMessage()
// calls listen() on the target port before transmitting so the response
// is always captured on the correct port.
SoftwareSerial* activeExtSerial = &ExtSerial1;
// register ranges used to select the external serial port
const uint8_t extSerial1RegMin = 2;  // registers 2-10  -> ExtSerial1
const uint8_t extSerial1RegMax = 10;
const uint8_t extSerial2RegMin = 11; // registers 11-20 -> ExtSerial2
const uint8_t extSerial2RegMax = 20;
const uint8_t maxMessage = 32;
const uint8_t cmdRegLen = 2; // register length (99***)
const uint8_t cmdDatLen = 3; // data length (**999)
const char serialDataStart = '<';
const char serialDataEnd = '>';
const char respDelimiter = '|';
char serialMessageOut[maxMessage + 1];
char serialMessageIn[maxMessage + 1];
uint16_t serialCurPos = 0;
bool serialFwrdMode = 0;
bool serialReading = 0;
bool serialMsgEnd = 0;
// 1 = the exchange with the external port was started by a local button, so
// its response belongs to no main-serial command and is not relayed
bool serialFwrdFromLocal = 0;
const uint16_t maxFwrdWait = 500; // max wait in (ms) for external serial response
Neotimer maxFwrdRead = Neotimer();
// a main-serial command takes ~12 ms to arrive at 9600 baud; a partial one
// with no new character for this long (in ms) lost its end and is abandoned
const uint16_t frameAbandonTime = 100;
uint32_t mainRxMillis = 0; // when the last main-serial character arrived

///////////////////////////////////////

// main control functions
// Executes commands addressed to register 1 (this device):
//   5 = report temperature & humidity ("TT.T~HH.H", or "X" before the
//       first reading).
// The response is placed in serialMessageOut; any other command leaves
// it empty, so it is answered "||".
void internalFunctions(uint16_t command) {
  if (command == 5) {
    // rooms temperature & humidity
    writeTempHumidity();
  }
}

// Samples a digital input pin 16 times back-to-back and returns a
// debounced consensus reading: 1 = all samples high, 0 = all samples low,
int powerSense(int powerSensePin) {
  const int inputReadings = 16;
  int total = 0;
  for (int idx = 0; idx < inputReadings; idx++) {
    // read then add the reading to the total
    total = total + digitalRead(powerSensePin);
  }
  switch (total) {
    case inputReadings:
    // high reading
      return 1;
    case 0:
    // low reading
      return 0;
    default:
    // invalid reading
      return -1;
  }
}

// Generates a 250 ms active-high pulse on the given output pin,
// used to press the power trigger of an attached device.
void powerPulse(int _powerPin) {
  digitalWrite(_powerPin, HIGH);
  delay(250);
  digitalWrite(_powerPin, LOW);
}

// Formats the most recent temperature/humidity readings as
// "TT.T~HH.H" into serialMessageOut, or "X" when no valid
// measurement has been taken yet.
void writeTempHumidity() {
  if (dhtDataValid == true) {
    char temperatureString[8];
    char humidityString[8];
    dtostrf(dhtTemp, 3, 1, temperatureString);
    dtostrf(dhtHumidity, 3, 1, humidityString);
    snprintf(serialMessageOut, sizeof(serialMessageOut), "%s~%s", temperatureString, humidityString);
  } else {
    snprintf(serialMessageOut, sizeof(serialMessageOut), "X");
  }
}

// Polls the DHT sensor (non-blocking, rate-limited) and, on a successful
// measurement, converts the temperature to Fahrenheit and stores the
// results in the dhtTemp / dhtHumidity globals.
void readTempHumidity() {
  float tempTemperature = 0.0;
  float tempHumidity = 0.0;
  bool isMeasurementSuccessful = measureDHT(&tempTemperature, &tempHumidity);
  if (isMeasurementSuccessful == true) {
    float multipliedByNine = tempTemperature * 9.0;
    float dividedByFive = multipliedByNine / 5.0;
    float fahrenheitTemperature = dividedByFive + 32.0;
    dhtTemp = fahrenheitTemperature;
    dhtHumidity = tempHumidity;
  }
}

// Attempts a DHT measurement no more often than DHT_SAMPLE_DELAY. Until
// the first reading has succeeded it does not wait that long: it starts
// DHT_STARTUP_DELAY after boot and is taken again (the driver's cooldown
// apart) until one succeeds, so a reading is there about 2.3 s after boot.
// Writes the raw Celsius temperature and relative humidity through the
// supplied pointers and returns true only when a new measurement
// completed; also latches dhtDataValid on the first success.
// The sensor's ~5 ms data transfer is read in one go, so it is started
// only while the serial link is idle (the sensor is simply held in its
// start signal until then). Interrupts stay on throughout, so a command
// arriving meanwhile is buffered by the UART and answered ~5 ms later.
static bool measureDHT(float *temperature, float *humidity) {
  if (temperature == nullptr || humidity == nullptr) return false;
  static unsigned long lastMeasurementTimestamp = millis();
  unsigned long currentTimestamp = millis();
  unsigned long elapsedDuration = currentTimestamp - lastMeasurementTimestamp;
  bool isTimeToMeasure = (elapsedDuration > DHT_SAMPLE_DELAY);
  if (dhtDataValid == false) {
    // no reading yet: take the first one as soon as the sensor has settled
    isTimeToMeasure = (currentTimestamp > DHT_STARTUP_DELAY);
  }
  if (isTimeToMeasure == true) {
    bool isLinkIdle = serialLinkIdle();
    bool isMeasurementComplete = DHT_SENSOR.measure(temperature, humidity, isLinkIdle);
    if (isMeasurementComplete == true) {
      lastMeasurementTimestamp = currentTimestamp;
      dhtDataValid = true;
      return true;
    }
  }
  return false;
}


/// initialization routines ///

// Arduino entry point: configures GPIO, timers and all serial ports.
void setup() {
  initGPIO();
  initTimers();
  initSerial();
}

// Configures every I/O pin (outputs low, inputs with pull-ups) and
// flashes the activity LED during the 500 ms startup delay.
void initGPIO() {
  // activity LED
  pinMode(LED_BUILTIN, OUTPUT);
  digitalWrite(LED_BUILTIN, HIGH);
  // 3.5mm digital input ports
  pinMode(PWR_IO_3, INPUT_PULLUP);
  pinMode(PWR_IO_4, INPUT_PULLUP);
  // 3.5mm analog in port
  pinMode(ADC_IN_1, INPUT_PULLUP);
  pinMode(ADC_IN_2, INPUT_PULLUP);
  // 3.5mm switch(s) in port
  pinMode(PWR_SWITCH_1, INPUT_PULLUP);
  pinMode(PWR_SWITCH_2, INPUT_PULLUP);
  // startup delay
  delay(500);
  digitalWrite(LED_BUILTIN, LOW);
}

// Places the external-serial response timeout timer in a known
// stopped state.
void initTimers() {
  maxFwrdRead.reset();
  maxFwrdRead.stop();
}

// Starts the main hardware serial port and both external software
// serial ports, selects ExtSerial1 as the default listening port,
// and clears the message buffers.
void initSerial() {
  Serial.begin(serialBaudRate);
  ExtSerial1.begin(serialBaudRate);
  ExtSerial2.begin(serialBaudRate);
  // SoftwareSerial receives on one port at a time; default to port #1
  activeExtSerial = &ExtSerial1;
  activeExtSerial->listen();
  serialMessageIn[0] = nullTrm;
  serialMessageOut[0] = nullTrm;
}

/// superloop ///

// Main loop: services the serial state machine and the local inputs.
void loop() {
  serialProcess();
  readDigitalInputs();
}

// Reads all local digital inputs (buttons/switches), sends their
// waiting commands and polls the temperature/humidity sensor.
void readDigitalInputs() {
  readPowerButton_1();
  readPowerButton_2();
  readPowerButton_3();
  sendPendingLocalCommands();
  readTempHumidity();
}

// Sends the buttons' waiting commands to register 10 (external port #1),
// one per exchange: the first one accepted occupies the link, so the
// others stay waiting until its response (or timeout) has passed.
void sendPendingLocalCommands() {
  sendPendingLocalCommand(&lampTogglePending, 8);     // toggle lamp
  sendPendingLocalCommand(&macsTogglePending, 9);     // toggle macs power
  sendPendingLocalCommand(&retropiTogglePending, 10); // toggle retropi
}

// Routes one waiting button command and clears its flag once the link
// took it: sendPendingLocalCommand(&lampTogglePending, 8) sends "10008".
// A command refused because the link is busy stays waiting.
void sendPendingLocalCommand(bool *isPending, uint16_t ctldata) {
  if (*isPending == 0) {
    return;
  }
  bool isAccepted = routeMessage(1, 10, ctldata);
  if (isAccepted == true) {
    *isPending = 0;
  }
}

// Debounces toggle switch #1 and, on a press (rising edge), queues a
// local "toggle lamp" command for register 10 (external port #1).
void readPowerButton_1() {
  // read pin state
  bool reading = digitalRead(PWR_SWITCH_1);
  // switch changed
  if (reading != powerButton_1Last) {
    // reset the debouncing timer
    powerButton_1Millis = millis();
  }
  if ((millis() - powerButton_1Millis) > buttonDebounce) {
    if (reading != powerButton_1State) {
      powerButton_1State = reading;
      // input button was pressed
      if (powerButton_1State == 1) { 
        lampTogglePending = 1; // toggle lamp
      }
    }
  }
  powerButton_1Last = reading;
}

// Monitors toggle switch #2 for a long press (buttonHoldTime) and, when
// held, queues a local "toggle macs power" command for register 10;
// fires once per hold until the switch is released.
void readPowerButton_2() {
  // read pin state
  bool reading = digitalRead(PWR_SWITCH_2);
  // switch changed
  if (reading != powerButton_2Last) {
    // reset the timer
    powerButton_2Millis = millis();
    if (reading == 0) {
      powerButton_2State = 0; 
    }
  }
  // check if the button is currently pressed (1) AND hasn't fired yet (state is 0)
  if (reading == 1 && powerButton_2State == 0) {
    // check if it has been held longer than the required hold time
    if ((millis() - powerButton_2Millis) >= buttonHoldTime) {
      // toggle macs power
      macsTogglePending = 1;
      // update state to 1 so the action doesn't fire again until released
      powerButton_2State = 1; 
    }
  }
  powerButton_2Last = reading;
}

// Debounces the button on PWR_IO_4 and, on a press (falling edge),
// queues a local "toggle retropi" command for register 10.
void readPowerButton_3() {
  // read pin state
  bool reading = digitalRead(PWR_IO_4);
  // switch changed
  if (reading != powerButton_3Last) {
    // reset the debouncing timer
    powerButton_3Millis = millis();
  }
  if ((millis() - powerButton_3Millis) > buttonDebounce) {
    if (reading != powerButton_3State) {
      powerButton_3State = reading;
      // input button was pressed
      if (powerButton_3State == 0) { 
        retropiTogglePending = 1; // toggle retropi
      }
    }
  }
  powerButton_3Last = reading;
}

//// RS-232 logic ////

// Clears both serial message buffers and the end-of-message flag,
// preparing the state machine for the next message.
void flushSerialBuffers() {
  serialMessageOut[0] = nullTrm;
  serialMessageIn[0] = nullTrm;
  serialMsgEnd = 0;
}

// Leaves external-response forwarding mode and stops/clears the
// response timeout timer.
void disableFwrdMode() {
  serialFwrdMode = 0;
  serialFwrdFromLocal = 0;
  maxFwrdRead.reset();
  maxFwrdRead.stop();
}

// True while the serial link has nothing in flight: no command arriving
// or waiting in the UART, none being processed and no external response
// awaited. Local button commands and the DHT reading wait for this.
bool serialLinkIdle() {
  if (serialFwrdMode == 1) {
    return false;
  }
  if (serialReading == 1) {
    return false;
  }
  if (serialMsgEnd == 1) {
    return false;
  }
  if (Serial.available() > 0) {
    return false;
  }
  return true;
}

// Serial state machine: reads commands from the main serial port,
// decodes and routes them, and while in forwarding mode relays the
// response from the currently selected external port (activeExtSerial)
// back to the main serial port. Enforces the external response timeout.
void serialProcess() {
  // read main serial port
  if (serialFwrdMode == 0) {
    if (serialMsgEnd == 0) {
      if (Serial.available()) {
        mainRxMillis = millis();
        readSerialData(Serial.read(), serialDataStart, serialDataEnd);
      } else {
        abandonStalledCommand();
      }
    } else {
      // process serial data
      decodeMessage();
      // send response to main serial
      if (serialFwrdMode == 0) { writeSerialData(); }
      flushSerialBuffers();
    }
  }
  // forwarding mode enabled
  if (serialFwrdMode == 1) {
    // listen to the selected external serial port when in forwarding mode
    if (activeExtSerial->available()) {
      relayExtResponse(activeExtSerial->read());
    }
  }
  // external serial reponse timeout
  if (maxFwrdRead.done()) {
    // a local button's exchange has no main-serial command to answer
    if (serialFwrdFromLocal == 0) {
      Serial.print("*EXT-232 MAX WAIT EXCEEDED!*\n");
      Serial.flush();
    }
    digitalWrite(LED_BUILTIN, LOW);
    // FIX: reset the character reader state as well, otherwise a timeout
    // that hits mid-response leaves serialReading/serialCurPos dirty and
    // corrupts parsing of the next main-serial message
    serialReading = 0;
    serialCurPos = 0;
    disableFwrdMode();
    flushSerialBuffers();
  }
}

// Drops a partly received main-serial command that has had no new
// character for frameAbandonTime: its end was lost, and left in place it
// would swallow the start of the next command and keep the link busy.
void abandonStalledCommand() {
  if (serialReading == 0) {
    return;
  }
  uint32_t idleDuration = millis() - mainRxMillis;
  if (idleDuration > frameAbandonTime) {
    serialReading = 0;
    serialCurPos = 0;
    serialMessageIn[0] = nullTrm;
  }
}

// Takes one character of the external port's "|...|" response and passes
// it straight on to the main serial port, so the response reaches the Pi
// as it arrives instead of after it has been received whole:
//   first '|'  -> "|" and the activity LED on
//   content    -> the same character
//   second '|' -> "|\n", the LED off and forwarding mode ended
// Characters before the first '|' are ignored, as readSerialData() does.
// The response to a local button's command is read the same way but not
// passed on: no main-serial command is waiting for it, and it would be
// taken for the answer to the next one.
void relayExtResponse(char rc) {
  bool wasReading = serialReading;
  readSerialData(rc, respDelimiter, respDelimiter);
  bool isRelayed = (serialFwrdFromLocal == 0);
  bool isResponseStart = (wasReading == 0 && serialReading == 1);
  bool isResponseEnd = (serialMsgEnd == 1);
  if (isResponseStart == true) {
    if (isRelayed == true) {
      digitalWrite(LED_BUILTIN, HIGH);
      Serial.print(respDelimiter);
    }
  } else if (isResponseEnd == true) {
    if (isRelayed == true) {
      Serial.print(respDelimiter);
      Serial.print('\n');
      Serial.flush();
      digitalWrite(LED_BUILTIN, LOW);
    }
    disableFwrdMode();
    flushSerialBuffers();
  } else if (wasReading == 1) {
    if (isRelayed == true) {
      Serial.print(rc);
    }
  }
}

// Character-by-character framed reader: waits for startInd, buffers
// characters into serialMessageIn (overflow-safe), and sets serialMsgEnd
// when endInd is received. Used for both main-serial commands ('<'/'>')
// and external-serial responses ('|'/'|'). A startInd inside a command
// starts it over: the payload never holds '<', so it is the next command
// following one whose '>' was lost.
void readSerialData(char rc, char startInd ,char endInd) {
  if (serialReading == 1) {
    // end-of-reading
    if (rc == endInd) {
      // terminate the string
      serialMessageIn[serialCurPos] = nullTrm;
      serialReading = 0;
      serialCurPos = 0;
      serialMsgEnd = 1;
    } else if (rc == startInd) {
      // new command beginning mid-read, discard the stale partial one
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

// Writes the local response in serialMessageOut to the main serial
// port, delimiter-framed ("|...|\n"), while blinking the activity LED.
void writeSerialData() {
  digitalWrite(LED_BUILTIN, HIGH);
  Serial.print(respDelimiter);
  for(uint8_t _idx = 0; _idx < maxMessage; _idx++) {
    char _fwrdChr = serialMessageOut[_idx];
    if (_fwrdChr != nullTrm) {
      Serial.print(_fwrdChr); 
    } else {
      break;
    }
  }
  Serial.print(respDelimiter);
  Serial.print('\n');
  Serial.flush();
  digitalWrite(LED_BUILTIN, LOW);
}

// Validates and decodes a received main-serial message of the form
// "9,9,RRDDD": verifies the delimiter count and the leading "9" prefix,
// then hands the position of the command payload to processCmdData().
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
    Serial.flush();
  }
}

// Extracts the fixed-length numeric control code from the message
// starting at messageStart, splits it into the 2-digit register select
// and 3-digit command data, then routes the command via routeMessage().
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
    Serial.flush();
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
  // FIX: start at cmdRegLen (the character AFTER the register field).
  // The old start index (cmdDatLen - 1) only worked because both
  // constants happen to equal 2; changing either would have broken it.
  char _datarr[cmdDatLen + 1];
  uint8_t _dataidx = 0;
  for(uint8_t _idx = cmdRegLen; _idx < _cmdlen; _idx++) {
    _datarr[_dataidx] = _cmdarr[_idx];
    _dataidx++;
  }
  _datarr[_dataidx] = nullTrm;
  uint16_t _ctldata = atoi(_datarr);
  // route message (from main serial)
  routeMessage(0,_register,_ctldata);
}

// Routes a decoded command by its register select value:
//   register 1     -> internalFunctions() on this device
//   registers 2-10 -> forwarded to ExtSerial1
//   registers 11-20-> forwarded to ExtSerial2
//   anything else  -> rejected with *INVALID REGISTER!* (main-serial origin)
// origin: 0 = message from main serial (forward serialMessageIn verbatim),
//         1 = message from a local device (build "RRDDD" payload with the
//             "9,9," prefix first). Local-origin messages are refused while
//             a serial message is being received/processed/forwarded.
// Selects and listens on the target external port before transmitting so
// its response is captured (SoftwareSerial receives on one port at a time),
// then arms the response timeout and enters forwarding mode.
// Returns true when the message was taken, false when a local-origin
// message was refused because the link is busy (the caller sends it again).
bool routeMessage(bool origin, uint8_t reg, uint16_t ctldata) {
  // 0 = message from main serial
  // 1 = message from local device
  if (origin == 1) {
    // refuse routing while the link is busy with a serial message
    bool isLinkIdle = serialLinkIdle();
    if (isLinkIdle == false) {
      return false;
    }
  }
  /// route data by register ///
  if (reg == 1) {
    internalFunctions(ctldata);
  } else if ((reg >= extSerial1RegMin && reg <= extSerial1RegMax) ||
             (reg >= extSerial2RegMin && reg <= extSerial2RegMax)) {
    // select the target external serial port by register range
    if (reg <= extSerial1RegMax) {
      activeExtSerial = &ExtSerial1;
    } else {
      activeExtSerial = &ExtSerial2;
    }
    // receive on the selected port (SoftwareSerial listens to one port at a time)
    activeExtSerial->listen();
    // discard what an earlier exchange left behind (the '\n' after each
    // response, or a response that came after its timeout), so it cannot
    // be taken for this command's response
    while (activeExtSerial->available()) {
      activeExtSerial->read();
    }
    if (origin == 1) {
      // combine fixed-length register and command data
      serialMessageIn[0] = nullTrm;
      uint8_t totalMsgLength = cmdRegLen + cmdDatLen + 1;
      snprintf(serialMessageIn, totalMsgLength, "%02d%03d", reg, ctldata);
    }
    /// send message to the selected external serial port ///
    activeExtSerial->print(serialDataStart);
    if (origin == 1) {
      activeExtSerial->print("9,9,"); // static characters
    }
    for(uint8_t _idx = 0; _idx < maxMessage; _idx++) {  
      char _vchr;
      _vchr = serialMessageIn[_idx];
      if (_vchr == nullTrm) {
        break;
      }
      activeExtSerial->print(_vchr);
    }
    activeExtSerial->print(serialDataEnd);
    activeExtSerial->print('\n');
    Serial.flush();
    // listen for external serial reponse
    serialFwrdMode = 1;
    serialFwrdFromLocal = origin;
    maxFwrdRead.set(maxFwrdWait);
    maxFwrdRead.start();
  } else {
    // register outside all defined ranges (0 or 21+)
    if (origin == 0) {
      Serial.print("*INVALID REGISTER!*");
      Serial.flush();
    }
  }
  return true;
}

//// DHT sensor driver (see the notice at the top of this file) ////

/*
 * Constructor for the sensor.  It remembers the pin number and the
 * type of sensor, and initializes internal variables.
 */
DHT_nonblocking::DHT_nonblocking( uint8_t pin, uint8_t type )
	: _pin( pin ),
	  _type( type ),
	  _bit( digitalPinToBitMask( pin ) ),
	  _port( digitalPinToPort( pin ) ),
	  _maxcycles( microsecondsToClockCycles( 1000 ) )
{
  dht_state = DHT_IDLE;

  pinMode( _pin, INPUT );
  digitalWrite( _pin, HIGH );
}



/*
 * Instruct the DHT to begin sampling.  Keep polling until it returns true.
 * The tempearture is in degrees Celsius, and the humidity is in %.
 * The sensor's data transfer (about 5 ms, read in one go) starts only on a
 * poll with allow_read true; until then the start signal is simply held,
 * so the caller chooses a moment when it can afford the pause.
 */
bool DHT_nonblocking::measure( float *temperature, float *humidity, bool allow_read )
{
  if( read_nonblocking( allow_read ) == true )
  {
    *temperature = read_temperature( );
    *humidity    = read_humidity( );
    return( true );
  }
  else
  {
    return( false );
  }
}



/* The temperature of the last read, in degrees Celsius. */
float DHT_nonblocking::read_temperature( ) const
{
  int16_t value;
  float   to_return;

  switch( _type )
  {
  case DHT_TYPE_11:
    value = data[ 2 ];
    to_return = (float) value;
    break;

  case DHT_TYPE_21:
  case DHT_TYPE_22:
    value = ( data[ 2 ] & 0x7f ) << 8;
    value |= data[ 3 ];
    if( ( data[ 2 ] & 0x80 ) != 0 )
    {
      value = -value;
    }
    to_return = ( (float) value ) / 10.0;
    break;

  default:
    to_return = NAN;
    break;
  }

  return( to_return );
}



/* The relative humidity of the last read, in %. */
float DHT_nonblocking::read_humidity( ) const
{
  uint16_t value;
  float   to_return;

  switch( _type )
  {
  case DHT_TYPE_11:
    value =  data[ 0 ];
    to_return = (float) value;
    break;

  case DHT_TYPE_21:
  case DHT_TYPE_22:
    value =  data[ 0 ] << 8;
    value |= data[ 1 ];
    to_return = (float)value / 10.0;
    break;

  default:
    to_return = NAN;
    break;
  }

  return( to_return );
}



/*
 * Expect the input to be at the specified level and return the number
 * of loop cycles spent there.  This is identical to Adafruit's blocking
 * driver.
 */
uint32_t DHT_nonblocking::expect_pulse(bool level) const
{
  uint32_t count = 0;
  // On AVR platforms use direct GPIO port access as it's much faster and better
  // for catching pulses that are 10's of microseconds in length:
  #ifdef __AVR
    uint8_t portState = level ? _bit : 0;
    while ((*portInputRegister(_port) & _bit) == portState) {
      if (count++ >= _maxcycles) {
        return 0; // Exceeded timeout, fail.
      }
    }
  // Otherwise fall back to using digitalRead (this seems to be necessary on ESP8266
  // right now, perhaps bugs in direct port access functions?).
  #else
    while (digitalRead(_pin) == level) {
      if (count++ >= _maxcycles) {
        return 0; // Exceeded timeout, fail.
      }
    }
  #endif

  return count;
}



/*
 * State machine of the non-blocking read.  The data transfer is read only
 * when allow_read is true.
 */
bool DHT_nonblocking::read_nonblocking( bool allow_read )
{
  bool status = false;

  switch( dht_state )
  {
  /* We may begin measuring any time. */
  case DHT_IDLE:
    dht_state = DHT_BEGIN_MEASUREMENT;
    break;

  /* Initiate a sensor read.  The read begins by going to high impedance
     state for 250 ms. */
  case DHT_BEGIN_MEASUREMENT:
    digitalWrite( _pin, HIGH );
    /* Reset 40 bits of received data to zero. */
    data[ 0 ] = data[ 1 ] = data[ 2 ] = data[ 3 ] = data[ 4 ] = 0;
    dht_timestamp = millis( );
    dht_state = DHT_BEGIN_MEASUREMENT_2;
    break;

  /* After the high impedance state, pull the pin low for 20 ms. */
  case DHT_BEGIN_MEASUREMENT_2:
    /* Wait for 250 ms. */
    if( millis( ) - dht_timestamp > 250 )
    {
      pinMode( _pin, OUTPUT );
      digitalWrite( _pin, LOW );
      dht_timestamp = millis( );
      dht_state = DHT_DO_READING;
    }
    break;

  case DHT_DO_READING:
    /* Wait for 20 ms, then for the caller to allow the read.  The pin
       stays low meanwhile; the sensor answers only once it is released. */
    if( ( millis( ) - dht_timestamp > 20 ) && ( allow_read == true ) )
    {
      dht_timestamp = millis( );
      dht_state = DHT_COOLDOWN;
      status = read_data( );
//      if( status != true )
//      {
//        Serial.println( "Reading failed" );
//      }
    }
    break;

  /* If it has been less than two seconds since the last time we read
     the sensor, then let the sensor cool down.. */
  case DHT_COOLDOWN:
    if( millis( ) - dht_timestamp > COOLDOWN_TIME )
    {
      dht_state = DHT_IDLE;
    }
    break;

  default:
    break;
  }

  return( status );
}



/*
 * Read sensor data, based on Adafruit's blocking driver.
 *
 * Interrupts are left ON, unlike Adafruit's driver: with them off for the
 * ~5 ms transfer the UART dropped the serial characters that arrived
 * meanwhile, and millis() lost time.  A bit is told by comparing its high
 * pulse (~26 us for a 0, ~70 us for a 1) with the ~50 us low pulse before
 * it, so a UART or timer interrupt (a few microseconds) inside a pulse does
 * not change the outcome.  A longer interruption loses pulses, which ends
 * the read at once, and a wrong bit fails the checksum: either way the read
 * fails and is taken again after the cooldown, never reported as a value.
 */
bool DHT_nonblocking::read_data( )
{
  uint32_t cycles[ 80 ];

  {
    // End the start signal by setting data line high for 40 microseconds.
    digitalWrite( _pin, HIGH );
    delayMicroseconds( 40 );

    // Now start reading the data line to get the value from the DHT sensor.
    pinMode( _pin, INPUT );
    // Delay a bit to let sensor pull data line low.
    delayMicroseconds( 10 );

    // First expect a low signal for ~80 microseconds followed by a high signal
    // for ~80 microseconds again.
    if( expect_pulse( LOW ) == 0 )
    {
      return( false );
    }
    if( expect_pulse( HIGH ) == 0 )
    {
      return( false );
    }

    // Now read the 40 bits sent by the sensor.  Each bit is sent as a 50
    // microsecond low pulse followed by a variable length high pulse.  If the
    // high pulse is ~28 microseconds then it's a 0 and if it's ~70 microseconds
    // then it's a 1.  We measure the cycle count of the initial 50us low pulse
    // and use that to compare to the cycle count of the high pulse to determine
    // if the bit is a 0 (high state cycle count < low state cycle count), or a
    // 1 (high state cycle count > low state cycle count). Note that for speed all
    // the pulses are read into a array and then examined in a later step.
    // A pulse that never came (0) ends the read here rather than waiting out
    // the timeout of every pulse still to come.
    for( int i = 0; i < 80; i += 2 )
    {
      cycles[ i     ] = expect_pulse( LOW );
      if( cycles[ i ] == 0 )
      {
        return( false );
      }
      cycles[ i + 1 ] = expect_pulse( HIGH );
      if( cycles[ i + 1 ] == 0 )
      {
        return( false );
      }
    }

    /* Timing critical code is now complete. */
  }

  // Inspect pulses and determine which ones are 0 (high state cycle count < low
  // state cycle count), or 1 (high state cycle count > low state cycle count).
  for( int i = 0; i < 40; ++i )
  {
    uint32_t low_cycles  = cycles[ 2 * i     ];
    uint32_t high_cycles = cycles[ 2 * i + 1 ];
    if( ( low_cycles == 0 ) || ( high_cycles == 0 ) )
    {
      return( false );
    }
    data[ i / 8 ] <<= 1;
    // Now compare the low and high cycle times to see if the bit is a 0 or 1.
    if( high_cycles > low_cycles )
    {
      // High cycles are greater than 50us low cycle count, must be a 1.
      data[ i / 8 ] |= 1;
    }
    // Else high cycles are less than (or equal to, a weird case) the 50us low
    // cycle count so this must be a zero.  Nothing needs to be changed in the
    // stored data.
  }

  // Check we read 40 bits and that the checksum matches.
  if( data[ 4 ] == ( ( data[ 0 ] + data[ 1 ] + data[ 2 ] + data[ 3 ]) & 0xFF ) )
  {
    return( true );
  }
  else
  {
    return( false );
  }
}
