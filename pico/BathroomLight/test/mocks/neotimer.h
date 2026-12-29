// =====================================================================================
// test/mocks/neotimer.h
// Host stand-in for the Neotimer library: repeat() returns true once per interval of millis().
// Like the real library, its functions are defined here in the header and not inline, so only
// one file of the firmware may include it; a second one fails to link here as it would on the
// Pico.
// =====================================================================================
#pragma once

#include <Arduino.h>

class Neotimer {
 public:
  Neotimer(uint32_t intervalMs);
  bool repeat();

 private:
  uint32_t interval;
  uint32_t lastMs = 0;
  bool started = false;
};

Neotimer::Neotimer(uint32_t intervalMs) : interval(intervalMs) {
}

// true once every interval; the first call starts the timer
bool Neotimer::repeat() {
  uint32_t nowMs = millis();
  if (!started) {
    started = true;
    lastMs = nowMs;
    return false;
  }
  uint32_t elapsedMs = nowMs - lastMs;
  if (elapsedMs < interval) {
    return false;
  }
  lastMs = nowMs;
  return true;
}
