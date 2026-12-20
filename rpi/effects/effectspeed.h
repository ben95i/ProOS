// effectspeed.h — the effect speed the website sets, as a slider level
//
// pixelserver holds the speed as it holds the brightness: a level 0-255 on its
// control API (GET /speed, /set?s=<n>). Every effect keeps its animation time by
// an EffectClock (effect.h), which runs at the speed of the level set now, and
// below real speed the output fades each change of picture in (FrameBlender,
// frameblender.h), so slow motion stays smooth.
//
// The level runs from the slowest speed up to real speed at SPEED_LEVEL_REAL,
// the top. It is a logarithmic scale, so equal slider steps feel like equal
// changes of speed:
//   level   0 -> MIN_SPEED_FACTOR (slowest)
//   level 255 -> 1.0 (real speed)
// No level runs an effect faster than real speed.

#pragma once

#include <cmath>

namespace effectspeed {

// --- Speed range ---
// Range 0.01-1.0. The slowest speed, at the slider's left end. The output
// cross-fades every change of picture below real speed, so a stepping effect
// still moves smoothly at this end.
constexpr double MIN_SPEED_FACTOR = 0.1;

// --- Slider levels ---
constexpr int SPEED_LEVEL_MIN = 0;
constexpr int SPEED_LEVEL_MAX = 255;
// Real speed, the slider's right end, and the level pixelserver starts at
// (PIXELS_SPEED_REAL in www/html/dropdowns.js).
constexpr int SPEED_LEVEL_REAL = SPEED_LEVEL_MAX;

// Clamps a level into the slider's range: clampSpeedLevel(300) -> 255
inline int clampSpeedLevel(int speedLevel) {
    if (speedLevel < SPEED_LEVEL_MIN) {
        return SPEED_LEVEL_MIN;
    }
    if (speedLevel > SPEED_LEVEL_MAX) {
        return SPEED_LEVEL_MAX;
    }
    return speedLevel;
}

// The speed a slider level stands for, as a factor of real speed:
//   speedFactorForLevel(0)   -> 0.1
//   speedFactorForLevel(128) -> about 0.32 (halfway, on the log scale)
//   speedFactorForLevel(255) -> 1.0
inline double speedFactorForLevel(int speedLevel) {
    const int clampedLevel = clampSpeedLevel(speedLevel);
    const int stepsBelowReal = SPEED_LEVEL_REAL - clampedLevel;
    if (stepsBelowReal == 0) {
        return 1.0;
    }
    const double stepsInRange = static_cast<double>(SPEED_LEVEL_REAL - SPEED_LEVEL_MIN);
    const double slowFraction = static_cast<double>(stepsBelowReal) / stepsInRange;
    return std::pow(MIN_SPEED_FACTOR, slowFraction);
}

}  // namespace effectspeed
