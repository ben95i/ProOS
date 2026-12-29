// =====================================================================================
// zones.h
// BathroomLight: each LED's zone. A zone is occupied from motion within the LED's trigger
// distance until nothing has been detected within its hold distance for the LED's off delay;
// a motion activated LED is on while its zone is occupied. The sensor's reports arrive
// through handleZoneDetection(), and updateOccupancy() runs the off delays on every pass of
// loop().
// =====================================================================================
#pragma once

#include "common.h"
#include "radar.h"

// ---- zone occupancy ----
// an LED's zone is occupied from motion within its trigger distance until nothing has been
// detected within its hold distance (calculateZoneHoldRangeCm) for its off delay
extern bool zoneOccupied[LED_COUNT];
extern uint32_t zoneLastDetectionMs[LED_COUNT];

// ---- hold time and distances ----
uint32_t calculateZoneHoldMs(uint8_t led);
uint16_t calculateSensorRangeCm();
uint16_t calculateZoneHoldRangeCm();

// ---- occupancy ----
void handleZoneDetection(uint8_t led, const RadarTarget &motion, const RadarTarget &presence);
void updateOccupancy();
void clearZone(uint8_t led, const char *reason);
