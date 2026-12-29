// =====================================================================================
// modes.h
// BathroomLight: the light mode of each LED (always off, motion activated, always on; the
// values are in common.h): putting an LED where its mode calls for, and what a mode lets an
// on or off command do.
// =====================================================================================
#pragma once

#include "common.h"

const char *lightModeName(uint16_t lightMode);

// ---- putting the LEDs where their modes call for ----
void applyLightMode(uint8_t led);
void applyAllLightModes();

// ---- what a mode lets a command do ----
bool commandMayTurnLedOn(uint8_t led);
bool commandMayTurnLedOff(uint8_t led);
const char *ledStaysOffReason(uint8_t led);
