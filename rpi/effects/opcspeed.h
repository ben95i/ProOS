// opcspeed.h — the effect speed shared by the OPC servers and the effect programs
//
// The speed is held by the OPC server (fcproxy or opcserver) as a slider level,
// set over its HTTP API like the brightness, and sent to every connected effect
// over the effect's own OPC connection, as a system-exclusive message going the
// other way. Each effect keeps its animation time by an EffectClock
// (opcclient.h), which runs at the speed the server last sent.
//
// The level runs 0-255 like the brightness, with SPEED_LEVEL_REAL in the middle
// for real speed. Each half is a logarithmic scale, so equal slider steps feel
// like equal changes of speed either side:
//   level   0 -> MIN_SPEED_FACTOR (slowest)
//   level 128 -> 1.0 (real speed)
//   level 255 -> MAX_SPEED_FACTOR (fastest)
//
// Header only, so the effects (linking opcclient.cpp) and the servers (linking
// opcutils.cpp) share one copy without linking each other's code.

#pragma once

#include <cmath>
#include <cstddef>
#include <cstdint>

namespace opcspeed {

// --- Speed range ---
// Range 0.01-1.0. The slowest speed, at the slider's left end. Below real speed
// the servers cross-fade every change of picture (FrameBlender, opcutils.h), so
// a stepping effect still moves smoothly at this end.
constexpr double MIN_SPEED_FACTOR = 0.1;
// Range 1.0-10.0. The fastest speed, at the slider's right end. An effect runs
// its animation this many times faster; its frame rate stays the same.
constexpr double MAX_SPEED_FACTOR = 4.0;

// --- Slider levels ---
constexpr int SPEED_LEVEL_MIN = 0;
constexpr int SPEED_LEVEL_MAX = 255;
// Real speed, and the level every server starts at. The website's sliders rest
// here (PIXELS_SPEED_REAL in shared/html/dropdowns.js).
constexpr int SPEED_LEVEL_REAL = 128;

// --- Wire format ---
// OPC system-exclusive (command 255) message, server to effect:
//   [channel 0][255][length high][length low][system id high][system id low]
//   [SPEED_MESSAGE_COMMAND][level]
// The system id is ProOS's own ('P' 'S'), so a Fadecandy or any other OPC
// device never takes it for one of its messages.
constexpr uint8_t OPC_COMMAND_SYSTEM_EXCLUSIVE = 255;
constexpr uint8_t SPEED_SYSTEM_ID_HIGH = 0x50;
constexpr uint8_t SPEED_SYSTEM_ID_LOW = 0x53;
constexpr uint8_t SPEED_MESSAGE_COMMAND = 0x01;
constexpr size_t SPEED_HEADER_BYTES = 4;
constexpr size_t SPEED_PAYLOAD_BYTES = 4;
constexpr size_t SPEED_MESSAGE_BYTES = SPEED_HEADER_BYTES + SPEED_PAYLOAD_BYTES;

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
//   speedFactorForLevel(64)  -> about 0.32 (halfway, on the log scale)
//   speedFactorForLevel(128) -> 1.0
//   speedFactorForLevel(255) -> 4.0
inline double speedFactorForLevel(int speedLevel) {
    const int clampedLevel = clampSpeedLevel(speedLevel);
    const int stepsFromReal = clampedLevel - SPEED_LEVEL_REAL;
    if (stepsFromReal == 0) {
        return 1.0;
    }
    if (stepsFromReal > 0) {
        const double stepsInFastHalf = static_cast<double>(SPEED_LEVEL_MAX - SPEED_LEVEL_REAL);
        const double fastFraction = static_cast<double>(stepsFromReal) / stepsInFastHalf;
        return std::pow(MAX_SPEED_FACTOR, fastFraction);
    }
    const double stepsInSlowHalf = static_cast<double>(SPEED_LEVEL_REAL - SPEED_LEVEL_MIN);
    const double slowFraction = static_cast<double>(-stepsFromReal) / stepsInSlowHalf;
    return std::pow(MIN_SPEED_FACTOR, slowFraction);
}

// Fills `message` with the whole speed message for a level, header included.
inline void writeSpeedMessage(uint8_t message[SPEED_MESSAGE_BYTES], int speedLevel) {
    message[0] = 0;
    message[1] = OPC_COMMAND_SYSTEM_EXCLUSIVE;
    message[2] = 0;
    message[3] = static_cast<uint8_t>(SPEED_PAYLOAD_BYTES);
    message[4] = SPEED_SYSTEM_ID_HIGH;
    message[5] = SPEED_SYSTEM_ID_LOW;
    message[6] = SPEED_MESSAGE_COMMAND;
    message[7] = static_cast<uint8_t>(clampSpeedLevel(speedLevel));
}

// Reads the level out of a system-exclusive payload (the bytes after the OPC
// header). False when the payload is not a speed message.
inline bool readSpeedPayload(const uint8_t* payload, size_t payloadLength, int& speedLevel) {
    if (payload == nullptr || payloadLength < SPEED_PAYLOAD_BYTES) {
        return false;
    }
    const bool isOurSystem = payload[0] == SPEED_SYSTEM_ID_HIGH && payload[1] == SPEED_SYSTEM_ID_LOW;
    if (!isOurSystem || payload[2] != SPEED_MESSAGE_COMMAND) {
        return false;
    }
    speedLevel = payload[3];
    return true;
}

}  // namespace opcspeed
