// =====================================================================================
// test/mocks/Arduino.h
// Host stand-in for the arduino-pico core: only what the BathroomLight firmware uses. Time, the
// pins, the PWM output and the sensor's serial port are simulated by sim_hal.cpp, so the
// firmware runs unchanged on a PC.
// =====================================================================================
#pragma once

#include <stdint.h>
#include <stddef.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <stdarg.h>
#include <time.h>
#include <string>

// the system clock, which the Arduino build gives every file as -DF_CPU
#ifndef F_CPU
#define F_CPU 125000000L
#endif

// pin levels and modes, as in the arduino-pico core
const int LOW = 0;
const int HIGH = 1;
const int INPUT = 0;
const int OUTPUT = 1;
const uint8_t LED_BUILTIN = 64;           // the Pico W's LED sits on the Wi-Fi chip, numbered 64 by the core
const uint8_t CYW43_WL_GPIO_SMPS_PIN = 1; // the Wi-Fi chip's GPIO that sets the 3.3V regulator's mode

// time since boot, from the simulated clock
uint32_t millis();
uint64_t time_us_64();
void delay(uint32_t milliseconds);

// GPIO and PWM, recorded by the simulator
void pinMode(uint8_t pin, int mode);
void digitalWrite(uint8_t pin, int level);
void analogWrite(uint8_t pin, int dutyCycle);
void analogWriteFreq(uint32_t frequencyHz);
void analogWriteRange(uint32_t range);

// the parts of Arduino's String the firmware uses: holding text and c_str()
class String {
 public:
  String() {
  }
  String(const char *text) : value(text) {
  }
  const char *c_str() const {
    return value.c_str();
  }

 private:
  std::string value;
};

// the UART the C4002 is wired to: the simulated sensor's report frames are read from it
class HardwareSerial {
 public:
  void setTX(uint8_t pin);
  void setRX(uint8_t pin);
  void setFIFOSize(size_t size);
  int available();
  int read();
};
extern HardwareSerial Serial1;
