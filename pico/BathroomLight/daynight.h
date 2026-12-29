// =====================================================================================
// daynight.h
// BathroomLight: day and night mode. Each LED has a day and a night trigger distance; with the
// mode on and the clock set (timesync.h), the night distances are the ones in effect from the
// night's start to its end. activeTriggerRangeCm() is the distance in effect now, and
// applyDayNightPeriod() checks the time again, after a setting changed or once a second.
// =====================================================================================
#pragma once

#include "common.h"

// ---- the trigger distances in effect ----
// true while the night trigger distances are the ones in effect: day and night mode is on, the
// clock is set and it is night (see applyDayNightPeriod)
extern bool nightRangesActive;

uint16_t activeTriggerRangeCm(uint8_t led);
void applyDayNightPeriod();
