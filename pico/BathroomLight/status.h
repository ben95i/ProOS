// =====================================================================================
// status.h
// BathroomLight: the status reply (command 10): the sensor, the zones, the LEDs, every
// setting, day and night mode and the clock, as lines of text in the HTTP body.
// =====================================================================================
#pragma once

#include "common.h"

void writeRadarStatus(bool readSensorConfiguration);
