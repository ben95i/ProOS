// =====================================================================================
// zones.h
// BathroomLight: each LED's zone. A zone is occupied from motion within the LED's trigger
// distance until nothing has been detected within the hold distance for the off delay; a
// motion activated LED is on while its zone is occupied. The hold distance, the off delay and
// the time of the last detection are the same for both zones, so occupied zones empty
// together; each still becomes occupied on its own, and an off command or a change of mode
// empties one alone. The sensor's reports arrive through handleZoneDetection(), and
// updateOccupancy() runs the off delay on every pass of loop().
// =====================================================================================
#pragma once

#include "common.h"
#include "radar.h"

// ---- zone occupancy ----
// an LED's zone is occupied from motion within its trigger distance until nothing has been
// detected within the hold distance (calculateZoneHoldRangeCm) for the off delay
extern bool zoneOccupied[LED_COUNT];
// when a target was last detected in an empty zone or within the hold distance of an occupied
// one: every report that holds one occupied zone holds them all, so they share the time
extern uint32_t zoneLastDetectionMs;

// ---- hold time and distances ----
uint32_t calculateZoneHoldMs();
uint16_t calculateSensorRangeCm();
uint16_t calculateZoneHoldRangeCm();

// ---- occupancy ----
void handleZoneDetection(uint8_t led, const RadarTarget &motion, const RadarTarget &presence);
void updateOccupancy();
void clearZone(uint8_t led, const char *reason);
