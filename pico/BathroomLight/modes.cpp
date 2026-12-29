// =====================================================================================
// modes.cpp
// BathroomLight: the light mode of each LED and what it lets a command do. See modes.h.
// =====================================================================================
#include "modes.h"
#include "settings.h"
#include "lights.h"
#include "zones.h"


// ==== light modes ====

// Returns the readable name of a light mode.
const char *lightModeName(uint16_t lightMode) {
  bool knownMode = (lightMode < LIGHT_MODE_NAME_COUNT);
  if (!knownMode) {
    return "unknown";
  }
  return LIGHT_MODE_NAMES[lightMode];
}

// Returns true when an LED's light mode wants it on: always on does, always off doesn't, and
// motion activated does while the LED's zone is occupied.
static bool lightModeWantsLedOn(uint8_t led) {
  uint8_t lightMode = settings.lightMode[led];
  bool alwaysOn = (lightMode == LIGHT_MODE_ALWAYS_ON);
  bool motionActivated = (lightMode == LIGHT_MODE_MOTION);
  bool motionWantsLedOn = motionActivated && zoneOccupied[led];
  bool wantsLedOn = alwaysOn || motionWantsLedOn;
  return wantsLedOn;
}

// Brings an LED to what its light mode calls for, at boot and after a mode change: LED0 fades
// in to the on level or fades off, LED1 switches. An LED already where the mode wants it is
// left alone.
void applyLightMode(uint8_t led) {
  bool wantsLedOn = lightModeWantsLedOn(led);
  bool ledOnOrFadingOn = ledIsOnOrFadingOn(led);
  bool needsTurningOn = wantsLedOn && !ledOnOrFadingOn;
  bool needsTurningOff = !wantsLedOn && ledOnOrFadingOn;
  const char *modeName = lightModeName(settings.lightMode[led]);
  if (needsTurningOn) {
    turnLedOn(led, settings.led0OnLevel);
    logLedTurningOn(led, modeName);
  } else if (needsTurningOff) {
    turnLedOff(led);
    logLedTurningOff(led, modeName);
  }
}

// Brings both LEDs to what their light modes call for.
void applyAllLightModes() {
  for (uint8_t led = 0; led < LED_COUNT; led++) {
    applyLightMode(led);
  }
}

// Returns true when a command may turn an LED on: never in always off mode, and in motion
// activated mode only while the LED's zone is occupied or the LED is already on, so an empty
// zone stays dark until motion is detected in it.
bool commandMayTurnLedOn(uint8_t led) {
  uint8_t lightMode = settings.lightMode[led];
  bool alwaysOff = (lightMode == LIGHT_MODE_ALWAYS_OFF);
  bool motionActivated = (lightMode == LIGHT_MODE_MOTION);
  bool ledOnOrFadingOn = ledIsOnOrFadingOn(led);
  bool zoneEmptyAndDark = !zoneOccupied[led] && !ledOnOrFadingOn;
  bool motionKeepsLedOff = motionActivated && zoneEmptyAndDark;
  bool mayTurnOn = !alwaysOff && !motionKeepsLedOff;
  return mayTurnOn;
}

// Returns true when a command may turn an LED off: in every mode except always on.
bool commandMayTurnLedOff(uint8_t led) {
  bool alwaysOn = (settings.lightMode[led] == LIGHT_MODE_ALWAYS_ON);
  bool mayTurnOff = !alwaysOn;
  return mayTurnOff;
}

// Returns why a command was not allowed to turn an LED on, for the log.
const char *ledStaysOffReason(uint8_t led) {
  bool alwaysOff = (settings.lightMode[led] == LIGHT_MODE_ALWAYS_OFF);
  if (alwaysOff) {
    return "always off mode";
  }
  return "motion activated, zone empty";
}
