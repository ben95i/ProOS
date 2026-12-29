// =====================================================================================
// radar.h
// BathroomLight: the DFRobot C4002 mmWave presence sensor on Serial1. It is configured at boot
// (initRadar, tried again by retryRadarWhenDue until it answers) and then streams a detection
// report every 100 ms, which readRadar() parses and hands to the zones (zones.h).
// updateRadarRange() sends the sensor the distance the zones need after a setting changed.
// Only radar.cpp includes the sensor library, so its types stay out of every other file.
// =====================================================================================
#pragma once

#include "common.h"

// ---- C4002 mmWave presence sensor ----
const uint16_t RADAR_RANGE_CLOSEST_CM = 0;      // nearest detection distance sent to the sensor, always 0

// One target from a detection report. The sensor tracks a motion target and a presence
// target side by side, and reports the motion target even while its overall state reads
// static presence (someone standing still while a hand moves).
struct RadarTarget {
  bool seen;            // the report holds this target (its energy is above 0)
  uint16_t distanceCm;  // valid while seen, 0 included: right at the sensor
  uint8_t energy;
};
extern uint8_t radarTargetState; // last reported state: 0=none, 1=static presence, 2=motion

// ---- configuration ----
void initRadar();
void retryRadarWhenDue();
void updateRadarRange();

// ---- reports ----
void readRadar();

// ---- status reply sections ----
void appendRadarSensorStatus(uint32_t nowMs);
void appendFixedRadarConfiguration();
void appendSensorReadBack();
