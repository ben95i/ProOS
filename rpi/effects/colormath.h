// colormath.h — colour and wave maths the effects share
//
// One RGB colour type for every effect, the two hue-to-RGB conversions the
// effects use, and the shaping helpers stripes and miami build their patterns
// from (0-1 floats unless a function says otherwise).
//
//   RgbColor barColor = colormath::hsv255ToRgb(hue, 255, 255);
//   float redLevel = colormath::waveCosine(pixel.normX, phase, 1.0f, 0.0f, 0.7f);
//   frame[offset] = colormath::floatToByte(redLevel);

#pragma once

#include <algorithm>
#include <cmath>
#include <cstdint>

// One colour, 0-255 a channel.
struct RgbColor {
    uint8_t red;
    uint8_t green;
    uint8_t blue;
};

namespace colormath {

// The integer HSV conversion oscope and spectro draw their rainbows with: hue,
// saturation and value each 0-255, the hue in six sectors of 43.
// hsv255ToRgb(0, 255, 255) -> {255, 0, 0}, hsv255ToRgb(86, 255, 255) -> {0, 255, 0}
inline RgbColor hsv255ToRgb(int hueValue, int saturationValue, int brightnessValue) {
    constexpr int MAX_COLOR_VALUE = 255;
    constexpr int HSV_SECTOR_SIZE = 43;
    constexpr int HSV_REMAINDER_MULTIPLIER = 6;

    const uint8_t brightnessByte = static_cast<uint8_t>(brightnessValue);
    if (saturationValue == 0) {
        return {brightnessByte, brightnessByte, brightnessByte};
    }

    const int colorRegion = hueValue / HSV_SECTOR_SIZE;
    const int regionStart = colorRegion * HSV_SECTOR_SIZE;
    const int colorRemainder = (hueValue - regionStart) * HSV_REMAINDER_MULTIPLIER;

    const int unsaturatedShare = MAX_COLOR_VALUE - saturationValue;
    const uint8_t pColor = static_cast<uint8_t>((brightnessValue * unsaturatedShare) >> 8);
    const int fallingShare = MAX_COLOR_VALUE - ((saturationValue * colorRemainder) >> 8);
    const uint8_t qColor = static_cast<uint8_t>((brightnessValue * fallingShare) >> 8);
    const int risingShare = MAX_COLOR_VALUE - ((saturationValue * (MAX_COLOR_VALUE - colorRemainder)) >> 8);
    const uint8_t tColor = static_cast<uint8_t>((brightnessValue * risingShare) >> 8);

    switch (colorRegion) {
        case 0:
            return {brightnessByte, tColor, pColor};
        case 1:
            return {qColor, brightnessByte, pColor};
        case 2:
            return {pColor, brightnessByte, tColor};
        case 3:
            return {pColor, qColor, brightnessByte};
        case 4:
            return {tColor, pColor, brightnessByte};
        default:
            return {brightnessByte, pColor, qColor};
    }
}

// The float HSB conversion noise and maze colour with: hue, saturation and
// brightness as percentages (hue wraps at 100, the others are clamped), each
// channel truncated to a byte.
// hsbPercentToRgb(0.0f, 100.0f, 100.0f) -> {255, 0, 0}
inline RgbColor hsbPercentToRgb(float inputHueAngle, float inputSaturationPercentage,
                                float inputBrightnessPercentage) {
    constexpr float HSB_MAXIMUM_VALUE = 100.0f;
    constexpr float RGB_MAXIMUM_VALUE = 255.0f;

    float hueModulo = fmodf(inputHueAngle, HSB_MAXIMUM_VALUE);
    if (hueModulo < 0.0f) {
        hueModulo = hueModulo + HSB_MAXIMUM_VALUE;
    }
    float normalizedHue = hueModulo / HSB_MAXIMUM_VALUE;

    float normalizedSaturationRaw = inputSaturationPercentage / HSB_MAXIMUM_VALUE;
    float normalizedSaturation = std::clamp(normalizedSaturationRaw, 0.0f, 1.0f);

    float normalizedBrightnessRaw = inputBrightnessPercentage / HSB_MAXIMUM_VALUE;
    float normalizedBrightness = std::clamp(normalizedBrightnessRaw, 0.0f, 1.0f);

    if (normalizedSaturation == 0.0f) {
        float grayscaleFloatValue = normalizedBrightness * RGB_MAXIMUM_VALUE;
        uint8_t grayscaleValue = static_cast<uint8_t>(grayscaleFloatValue);
        return {grayscaleValue, grayscaleValue, grayscaleValue};
    }

    float colorSectorPosition = normalizedHue * 6.0f;
    float sectorFloorValue = floorf(colorSectorPosition);
    int sectorBaseIndex = static_cast<int>(sectorFloorValue);
    float sectorFraction = colorSectorPosition - sectorFloorValue;

    float inverseSaturation = 1.0f - normalizedSaturation;
    float intermediateValueP = normalizedBrightness * inverseSaturation;

    float partialSaturationQ = 1.0f - (normalizedSaturation * sectorFraction);
    float intermediateValueQ = normalizedBrightness * partialSaturationQ;

    float inverseSectorFraction = 1.0f - sectorFraction;
    float partialSaturationT = 1.0f - (normalizedSaturation * inverseSectorFraction);
    float intermediateValueT = normalizedBrightness * partialSaturationT;

    float finalRedFloat;
    float finalGreenFloat;
    float finalBlueFloat;
    switch (sectorBaseIndex % 6) {
        case 0:
            finalRedFloat = normalizedBrightness;
            finalGreenFloat = intermediateValueT;
            finalBlueFloat = intermediateValueP;
            break;
        case 1:
            finalRedFloat = intermediateValueQ;
            finalGreenFloat = normalizedBrightness;
            finalBlueFloat = intermediateValueP;
            break;
        case 2:
            finalRedFloat = intermediateValueP;
            finalGreenFloat = normalizedBrightness;
            finalBlueFloat = intermediateValueT;
            break;
        case 3:
            finalRedFloat = intermediateValueP;
            finalGreenFloat = intermediateValueQ;
            finalBlueFloat = normalizedBrightness;
            break;
        case 4:
            finalRedFloat = intermediateValueT;
            finalGreenFloat = intermediateValueP;
            finalBlueFloat = normalizedBrightness;
            break;
        default:
            finalRedFloat = normalizedBrightness;
            finalGreenFloat = intermediateValueP;
            finalBlueFloat = intermediateValueQ;
            break;
    }

    uint8_t finalRedByte = static_cast<uint8_t>(finalRedFloat * RGB_MAXIMUM_VALUE);
    uint8_t finalGreenByte = static_cast<uint8_t>(finalGreenFloat * RGB_MAXIMUM_VALUE);
    uint8_t finalBlueByte = static_cast<uint8_t>(finalBlueFloat * RGB_MAXIMUM_VALUE);
    return {finalRedByte, finalGreenByte, finalBlueByte};
}

// Clamps a value into [minimumBound, maximumBound]; NaN comes out as maximumBound:
// clampValue(1.4f, 0.0f, 1.0f) -> 1.0f
inline float clampValue(float inputValue, float minimumBound, float maximumBound) {
    return std::max(minimumBound, std::min(maximumBound, inputValue));
}

// Maps a value from one range onto another, without clamping:
// remapValue(0.45f, 0.4f, 0.5f, 0.0f, 1.0f) -> 0.5f
inline float remapValue(float inputValue, float originalMin, float originalMax, float targetMin, float targetMax) {
    return targetMin + (inputValue - originalMin) * (targetMax - targetMin) / (originalMax - originalMin);
}

// A cosine wave over `inputCoordinate` with a period and a phase (in periods),
// running between minimumOutput and maximumOutput:
// waveCosine(0.0f, 0.0f, 1.0f, 0.0f, 0.7f) -> 0.7f
inline float waveCosine(float inputCoordinate, float phaseOffset, float wavePeriod, float minimumOutput,
                        float maximumOutput) {
    float normalizedWave = (std::cos((inputCoordinate / wavePeriod - phaseOffset) * M_PI * 2.0f) / 2.0f) + 0.5f;
    return normalizedWave * (maximumOutput - minimumOutput) + minimumOutput;
}

// Stretches three channels away from `contrastCenter` by `contrastMultiplier`.
inline void applyContrast(float& redChannel, float& greenChannel, float& blueChannel, float contrastCenter,
                          float contrastMultiplier) {
    redChannel = (redChannel - contrastCenter) * contrastMultiplier + contrastCenter;
    greenChannel = (greenChannel - contrastCenter) * contrastMultiplier + contrastCenter;
    blueChannel = (blueChannel - contrastCenter) * contrastMultiplier + contrastCenter;
}

// The distance between two positions on a loop of length `modulusWrap`:
// modularDistance(1.0f, 92.0f, 93.0f) -> 2.0f
inline float modularDistance(float positionA, float positionB, float modulusWrap) {
    float absoluteDifference = std::fmod(std::abs(positionA - positionB), modulusWrap);
    return std::min(absoluteDifference, modulusWrap - absoluteDifference);
}

// A 0-1 level as a byte, clamped, so 1.0 is 255 rather than wrapping:
// floatToByte(1.0f) -> 255, floatToByte(-0.2f) -> 0
inline uint8_t floatToByte(float colorFloat) {
    return static_cast<uint8_t>(clampValue(colorFloat * 255.0f, 0.0f, 255.0f));
}

}  // namespace colormath
