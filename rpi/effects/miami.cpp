// miami.cpp — warm colour waves with black regions drifting through them and
// twinkles sweeping along the LEDs

#include "colormath.h"
#include "effect.h"
#include "effectclock.h"
#include "ledframe.h"

#include <algorithm>
#include <cmath>
#include <random>
#include <vector>

namespace {

// 1000 / 60 whole milliseconds, so 62.5 frames a second, as the program before
constexpr std::chrono::milliseconds MIAMI_FRAME_PERIOD(1000 / 60);

// The waves run at this share of the animation's time.
constexpr double WAVE_TIME_SCALE = 0.6;
constexpr double COLOR_WAVE_PERIOD_SECONDS = 4.0;
constexpr double REGION_WAVE_PERIOD_SECONDS = 10.0;
// The twinkle sweep crosses the LEDs once every TWINKLE_SWEEP_SECONDS.
constexpr double TWINKLE_SWEEP_SECONDS = 7.0;
constexpr double TWINKLE_CYCLES_PER_SECOND = 0.07;
constexpr float TWINKLE_DENSITY = 0.1f;
// The sweep's sharpness: its wave raised to this power.
constexpr float SWEEP_SHARPNESS = 20.0f;

class MiamiEffect : public Effect {
public:
    explicit MiamiEffect(const LedLayout& layout)
        : layoutPixels(layout.getPixels()), frame(layout), twinkleOffsets(layout.getPixels().size()) {
        // Each LED twinkles at its own point in the cycle, new for every run.
        std::mt19937 randomEngine(std::random_device{}());
        std::uniform_real_distribution<float> unitRange(0.0f, 1.0f);
        for (float& twinkleOffset : twinkleOffsets) {
            twinkleOffset = unitRange(randomEngine);
        }
    }

    void run(EffectContext& context) override {
        const int ledCount = static_cast<int>(layoutPixels.size());
        // the animation's time, run at the speed the website sets
        EffectClock effectClock(context);
        FrameTimer frameTimer(MIAMI_FRAME_PERIOD);

        do {
            // Time stays a double and every phase is wrapped to one period before it is
            // narrowed: a float running total loses its fine steps after about a day,
            // which made the animation visibly jerky.
            const double elapsedSeconds = effectClock.elapsedSeconds();
            const double waveSeconds = elapsedSeconds * WAVE_TIME_SCALE;
            const float colorWavePhase = static_cast<float>(std::fmod(waveSeconds / COLOR_WAVE_PERIOD_SECONDS, 1.0));
            const float regionWavePhase = static_cast<float>(std::fmod(waveSeconds / REGION_WAVE_PERIOD_SECONDS, 1.0));
            const float twinkleSweepPosition = static_cast<float>(std::fmod(waveSeconds, TWINKLE_SWEEP_SECONDS));
            const float twinkleTimePhase =
                static_cast<float>(std::fmod(elapsedSeconds * TWINKLE_CYCLES_PER_SECOND, 1.0));

            for (int ledIndex = 0; ledIndex < ledCount; ++ledIndex) {
                const LedPixel& pixel = layoutPixels[ledIndex];
                const RgbColor ledColor =
                    shadeLed(pixel, ledIndex, ledCount, colorWavePhase, regionWavePhase, twinkleSweepPosition,
                             twinkleTimePhase);
                frame.setLed(pixel, ledColor);
            }

            context.showFrame(frame.bytes());
        } while (frameTimer.waitForNextFrame(context));
    }

private:
    // The colour of one LED this frame, from its position, its place along the
    // LEDs and the frame's wave, region, sweep and twinkle phases.
    RgbColor shadeLed(const LedPixel& pixel, int ledIndex, int ledCount, float colorWavePhase, float regionWavePhase,
                      float twinkleSweepPosition, float twinkleTimePhase) const {
        // Warp the position through three waves, then rotate the axes.
        float warpedX = pixel.normX;
        float warpedY = pixel.normY;
        float warpedZ = 0.0f;  // the layouts are flat
        warpedY += colormath::waveCosine(warpedX + 0.2f * warpedZ, 0.0f, 1.0f, 0.0f, 0.6f);
        warpedZ += colormath::waveCosine(warpedX, 0.0f, 1.0f, 0.0f, 0.3f);
        warpedX += colormath::waveCosine(warpedY + warpedZ, 0.0f, 1.5f, 0.0f, 0.2f);
        const float rotatedX = warpedY;
        const float rotatedY = warpedZ;
        const float rotatedZ = warpedX;

        float redLevel = colormath::waveCosine(rotatedX, colorWavePhase, 2.5f, 0.0f, 1.0f);
        float greenLevel = colormath::waveCosine(rotatedY, colorWavePhase, 2.5f, 0.0f, 1.0f);
        float blueLevel = colormath::waveCosine(rotatedZ, colorWavePhase, 2.5f, 0.0f, 1.0f);
        colormath::applyContrast(redLevel, greenLevel, blueLevel, 0.5f, 1.4f);

        // Dim where the colours run together.
        float colorClamp = (redLevel + greenLevel + blueLevel) / 2.0f;
        colorClamp = colormath::remapValue(colorClamp, 0.4f, 0.5f, 0.0f, 1.0f);
        colorClamp = colormath::clampValue(colorClamp, 0.0f, 1.0f);
        colorClamp *= 0.9f;
        redLevel *= colorClamp;
        greenLevel *= colorClamp;
        blueLevel *= colorClamp;

        // The black regions drifting through.
        const float regionRed = colormath::waveCosine(rotatedX, regionWavePhase + 12.345f, 4.0f, 0.0f, 1.0f);
        const float regionGreen = colormath::waveCosine(rotatedY, regionWavePhase + 24.536f, 4.0f, 0.0f, 1.0f);
        const float regionBlue = colormath::waveCosine(rotatedZ, regionWavePhase + 34.675f, 4.0f, 0.0f, 1.0f);
        float regionClamp = (regionRed + regionGreen + regionBlue) / 2.0f;
        regionClamp = colormath::remapValue(regionClamp, 0.2f, 0.3f, 0.0f, 1.0f);
        regionClamp = colormath::clampValue(regionClamp, 0.0f, 1.0f);
        redLevel *= regionClamp;
        greenLevel *= regionClamp;
        blueLevel *= regionClamp;

        greenLevel = greenLevel * 0.6f + ((redLevel + blueLevel) / 2.0f) * 0.4f;

        // The sweep: dims the LEDs it passes a little, and lets twinkles show there.
        const float sweepPlace = twinkleSweepPosition - static_cast<float>(ledIndex) / ledCount;
        const float sweepWave = colormath::waveCosine(sweepPlace, 0.0f, 7.0f, 0.0f, 1.0f);
        const float sweepMask = std::pow(sweepWave, SWEEP_SHARPNESS);
        const float sweepDimming = 1.0f - sweepMask * 0.2f;
        redLevel *= sweepDimming;
        greenLevel *= sweepDimming;
        blueLevel *= sweepDimming;

        // The twinkle itself: each LED's own phase, sharpened, inside the sweep.
        float twinkleLevel = std::fmod((twinkleOffsets[ledIndex] * 7.0f + twinkleTimePhase), 1.0f);
        twinkleLevel = std::abs(twinkleLevel * 2.0f - 1.0f);
        twinkleLevel = colormath::remapValue(twinkleLevel, 0.0f, 1.0f, -1.0f / TWINKLE_DENSITY, 1.1f);
        twinkleLevel = colormath::clampValue(twinkleLevel, -0.5f, 1.1f);
        twinkleLevel = std::pow(twinkleLevel, 5.0f);
        twinkleLevel *= sweepMask;
        twinkleLevel = colormath::clampValue(twinkleLevel, -0.3f, 1.0f);

        redLevel += twinkleLevel;
        greenLevel += twinkleLevel;
        blueLevel += twinkleLevel;

        return {colormath::floatToByte(redLevel), colormath::floatToByte(greenLevel), colormath::floatToByte(blueLevel)};
    }

    const std::vector<LedPixel>& layoutPixels;
    LedFrame frame;
    std::vector<float> twinkleOffsets;
};

}  // namespace

std::unique_ptr<Effect> makeMiamiEffect(const LedLayout& layout, const EffectArguments&) {
    return std::make_unique<MiamiEffect>(layout);
}
