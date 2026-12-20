// frameblender.cpp — fades each change of picture in below real speed
// (see frameblender.h)

#include "frameblender.h"

#include <algorithm>
#include <array>
#include <cmath>
#include <cstring>

namespace {

// code -> its light, 0-1, under BLEND_LIGHT_GAMMA: lightForCode()[255] == 1.0
const float* lightForCode() {
    static const std::vector<float> lightTable = []() {
        std::vector<float> table(256);
        for (int code = 0; code < 256; ++code) {
            const float codeFraction = static_cast<float>(code) / 255.0f;
            table[code] = std::pow(codeFraction, BLEND_LIGHT_GAMMA);
        }
        return table;
    }();
    return lightTable.data();
}

// light, 0-1 -> the nearest code, worked out with pow(): the definition
// codeForLight() follows. calculateCodeForLight(0.5f) -> 194
uint8_t calculateCodeForLight(float light) {
    const float clampedLight = std::clamp(light, 0.0f, 1.0f);
    const float codeFraction = std::pow(clampedLight, 1.0f / BLEND_LIGHT_GAMMA);
    const float code = codeFraction * 255.0f;
    return static_cast<uint8_t>(std::lround(code));
}

// The float whose bits are `floatBits`, and back: floats from 0 to 1 are in
// the same order as their bits, so a search over the bits is a search over them.
float floatFromBits(uint32_t floatBits) {
    float value = 0.0f;
    std::memcpy(&value, &floatBits, sizeof(value));
    return value;
}

// For each code 1-255, the smallest light that calculateCodeForLight() turns
// into that code or more; entry 0 is unused. Built once, on this machine's own
// pow(), by a binary search over the floats from 0 to 1.
const std::array<float, 256>& codeThresholds() {
    static const std::array<float, 256> thresholdTable = []() {
        std::array<float, 256> thresholds{};
        const uint32_t zeroBits = 0x00000000u;  // 0.0f
        const uint32_t oneBits = 0x3F800000u;   // 1.0f
        for (int code = 1; code < 256; ++code) {
            uint32_t lowBits = zeroBits;
            uint32_t highBits = oneBits;
            while (lowBits < highBits) {
                const uint32_t bitsSpan = highBits - lowBits;
                const uint32_t middleBits = lowBits + (bitsSpan / 2);
                const int middleCode = calculateCodeForLight(floatFromBits(middleBits));
                if (middleCode >= code) {
                    highBits = middleBits;
                } else {
                    lowBits = middleBits + 1;
                }
            }
            thresholds[code] = floatFromBits(lowBits);
        }
        return thresholds;
    }();
    return thresholdTable;
}

// light, 0-1 -> the nearest code, as calculateCodeForLight() gives it, by a
// binary search of the thresholds instead of a pow() per byte (checked equal for
// every float from 0 to 1): codeForLight(0.5f) -> 194
uint8_t codeForLight(float light) {
    const std::array<float, 256>& thresholds = codeThresholds();
    const float* const firstThreshold = thresholds.data() + 1;
    const float* const pastLastThreshold = thresholds.data() + thresholds.size();
    const float* const firstAbove = std::upper_bound(firstThreshold, pastLastThreshold, light);
    const long thresholdsAtOrBelow = firstAbove - firstThreshold;
    return static_cast<uint8_t>(thresholdsAtOrBelow);
}

}  // namespace

void FrameBlender::takeFrame(const uint8_t* frame, size_t length, TimePoint now, bool smoothing) {
    if (frame == nullptr || length == 0) {
        return;
    }
    if (length != targetFrame.size()) {
        targetFrame.assign(frame, frame + length);
        fadeFrom = targetFrame;
        mixScratch.assign(length, 0);
        isFadeRunning = false;
        hasChanged = false;
        return;
    }
    if (std::memcmp(frame, targetFrame.data(), length) == 0) {
        return;  // the same picture sent again
    }

    const bool hadChanged = hasChanged;
    const double secondsSinceLastChange = std::chrono::duration<double>(now - lastChange).count();
    lastChange = now;
    hasChanged = true;

    const bool isStep = hadChanged && secondsSinceLastChange > 0.0 &&
                        secondsSinceLastChange <= BLEND_LONGEST_STEP_SECONDS;
    if (smoothing == false || isStep == false) {
        targetFrame.assign(frame, frame + length);
        isFadeRunning = false;
        return;
    }

    // The new fade starts from what is on show now, which is part way through
    // the last fade when a change comes early, so nothing jumps.
    if (isFadeRunning == true) {
        const double fadeElapsed = std::chrono::duration<double>(now - fadeStart).count();
        const double fadeProgress = std::min(1.0, fadeElapsed / fadeSeconds);
        mixFrame(static_cast<float>(fadeProgress), mixScratch.data());
        fadeFrom.swap(mixScratch);
    } else {
        fadeFrom = targetFrame;
    }
    targetFrame.assign(frame, frame + length);
    fadeStart = now;
    fadeSeconds = secondsSinceLastChange;
    isFadeRunning = true;
}

bool FrameBlender::renderFrame(TimePoint now, bool smoothing, uint8_t* output) {
    const size_t length = targetFrame.size();
    if (length == 0) {
        return false;
    }
    if (isFadeRunning == true && smoothing == true) {
        const double fadeElapsed = std::chrono::duration<double>(now - fadeStart).count();
        const double fadeProgress = fadeElapsed / fadeSeconds;
        if (fadeProgress < 1.0) {
            mixFrame(static_cast<float>(std::max(0.0, fadeProgress)), output);
            return true;
        }
    }
    // the fade has ended, or the speed went back up to real time in the middle of it
    isFadeRunning = false;
    std::memcpy(output, targetFrame.data(), length);
    return false;
}

void FrameBlender::mixFrame(float progress, uint8_t* output) const {
    const float* const lightTable = lightForCode();
    codeThresholds();  // built before the loop, not on the first changed byte
    const size_t length = targetFrame.size();
    for (size_t byteIndex = 0; byteIndex < length; ++byteIndex) {
        const uint8_t fromCode = fadeFrom[byteIndex];
        const uint8_t toCode = targetFrame[byteIndex];
        if (fromCode == toCode) {
            output[byteIndex] = toCode;
            continue;
        }
        const float fromLight = lightTable[fromCode];
        const float toLight = lightTable[toCode];
        const float lightChange = toLight - fromLight;
        const float mixedLight = fromLight + (lightChange * progress);
        output[byteIndex] = codeForLight(mixedLight);
    }
}
