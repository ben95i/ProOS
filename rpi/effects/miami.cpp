// miami.cpp — warm colour waves with black regions drifting through them and
// twinkles sweeping along the LEDs

#include "colorutils.h"
#include "effect.h"

#include <algorithm>
#include <cmath>
#include <random>
#include <vector>

namespace {

// 1000 / 60 whole milliseconds, so 62.5 frames a second, as the program before
constexpr std::chrono::milliseconds MIAMI_FRAME_PERIOD(1000 / 60);
constexpr int COLOR_CHANNELS_COUNT = 3;

class MiamiEffect : public Effect {
public:
    explicit MiamiEffect(const LedLayout& layout)
        : layoutPixels(layout.getPixels()),
          outgoingNetworkPayloadBuffer(layout.getFrameBytes(), 0),
          randomizedPixelOffsets(layout.getPixels().size()) {
        // Each LED twinkles at its own point in the cycle, new for every run.
        std::mt19937 randomGeneratorStream(std::random_device{}());
        std::uniform_real_distribution<float> randomDistribution(0.0f, 1.0f);
        for (auto& singleRandomValue : randomizedPixelOffsets) {
            singleRandomValue = randomDistribution(randomGeneratorStream);
        }
    }

    void run(EffectContext& context) override {
        const int totalSystemPixelsCount = static_cast<int>(layoutPixels.size());
        // the animation's time, run at the speed the website sets
        EffectClock effectClock(context);
        FrameTimer frameTimer(MIAMI_FRAME_PERIOD);

        do {
            // Time stays a double and every phase is wrapped to one period before it is
            // narrowed: a float running total loses its fine steps after about a day,
            // which made the animation visibly jerky.
            double rawElapsedSecondsCount = effectClock.elapsedSeconds();
            double scaledElapsedSeconds = rawElapsedSecondsCount * 0.6;
            float colorWavePhase = static_cast<float>(std::fmod(scaledElapsedSeconds / 4.0, 1.0));
            float regionWavePhase = static_cast<float>(std::fmod(scaledElapsedSeconds / 10.0, 1.0));
            float twinkleSweepPosition = static_cast<float>(std::fmod(scaledElapsedSeconds, 7.0));
            float twinkleTimePhase = static_cast<float>(std::fmod(rawElapsedSecondsCount * 0.07, 1.0));

            std::fill(outgoingNetworkPayloadBuffer.begin(), outgoingNetworkPayloadBuffer.end(), 0);

            for (int pixelIteratorIndex = 0; pixelIteratorIndex < totalSystemPixelsCount; ++pixelIteratorIndex) {
                const LedPixel& specificTargetPixel = layoutPixels[pixelIteratorIndex];
            
                float mutatedCoordinateX = specificTargetPixel.normX;
                float mutatedCoordinateY = specificTargetPixel.normY;
                float mutatedCoordinateZ = 0.0f; // Defaulting to 0.0 for 2D layouts

                mutatedCoordinateY += ColorUtils::waveCosine(mutatedCoordinateX + 0.2f * mutatedCoordinateZ, 0.0f, 1.0f, 0.0f, 0.6f);
                mutatedCoordinateZ += ColorUtils::waveCosine(mutatedCoordinateX, 0.0f, 1.0f, 0.0f, 0.3f);
                mutatedCoordinateX += ColorUtils::waveCosine(mutatedCoordinateY + mutatedCoordinateZ, 0.0f, 1.5f, 0.0f, 0.2f);

                // Rotate
                float temporarySwappedValue = mutatedCoordinateX;
                mutatedCoordinateX = mutatedCoordinateY;
                mutatedCoordinateY = mutatedCoordinateZ;
                mutatedCoordinateZ = temporarySwappedValue;

                float calculatedRedChannel = ColorUtils::waveCosine(mutatedCoordinateX, colorWavePhase, 2.5f, 0.0f, 1.0f);
                float calculatedGreenChannel = ColorUtils::waveCosine(mutatedCoordinateY, colorWavePhase, 2.5f, 0.0f, 1.0f);
                float calculatedBlueChannel = ColorUtils::waveCosine(mutatedCoordinateZ, colorWavePhase, 2.5f, 0.0f, 1.0f);
                ColorUtils::applyContrast(calculatedRedChannel, calculatedGreenChannel, calculatedBlueChannel, 0.5f, 1.4f);

                float initialClampingFactor = (calculatedRedChannel + calculatedGreenChannel + calculatedBlueChannel) / 2.0f;
                initialClampingFactor = ColorUtils::remapValue(initialClampingFactor, 0.4f, 0.5f, 0.0f, 1.0f);
                initialClampingFactor = ColorUtils::clampValue(initialClampingFactor, 0.0f, 1.0f);
                initialClampingFactor *= 0.9f;
            
                calculatedRedChannel *= initialClampingFactor;
                calculatedGreenChannel *= initialClampingFactor;
                calculatedBlueChannel *= initialClampingFactor;

                // Secondary black out regions
                float regionClampRed = ColorUtils::waveCosine(mutatedCoordinateX, regionWavePhase + 12.345f, 4.0f, 0.0f, 1.0f);
                float regionClampGreen = ColorUtils::waveCosine(mutatedCoordinateY, regionWavePhase + 24.536f, 4.0f, 0.0f, 1.0f);
                float regionClampBlue = ColorUtils::waveCosine(mutatedCoordinateZ, regionWavePhase + 34.675f, 4.0f, 0.0f, 1.0f);
            
                float secondaryClampingFactor = (regionClampRed + regionClampGreen + regionClampBlue) / 2.0f;
                secondaryClampingFactor = ColorUtils::remapValue(secondaryClampingFactor, 0.2f, 0.3f, 0.0f, 1.0f);
                secondaryClampingFactor = ColorUtils::clampValue(secondaryClampingFactor, 0.0f, 1.0f);
            
                calculatedRedChannel *= secondaryClampingFactor;
                calculatedGreenChannel *= secondaryClampingFactor;
                calculatedBlueChannel *= secondaryClampingFactor;

                calculatedGreenChannel = calculatedGreenChannel * 0.6f + ((calculatedRedChannel + calculatedBlueChannel) / 2.0f) * 0.4f;

                // Fade behind twinkle
                float twinkleBackgroundFade = std::pow(ColorUtils::waveCosine(twinkleSweepPosition - static_cast<float>(pixelIteratorIndex) / totalSystemPixelsCount, 0.0f, 7.0f, 0.0f, 1.0f), 20.0f);
                twinkleBackgroundFade = 1.0f - twinkleBackgroundFade * 0.2f;
                calculatedRedChannel *= twinkleBackgroundFade;
                calculatedGreenChannel *= twinkleBackgroundFade;
                calculatedBlueChannel *= twinkleBackgroundFade;

                // Twinkle Logic
                float twinkleDensityFactor = 0.1f;
                float currentTwinklePhase = std::fmod((randomizedPixelOffsets[pixelIteratorIndex] * 7.0f + twinkleTimePhase), 1.0f);
                currentTwinklePhase = std::abs(currentTwinklePhase * 2.0f - 1.0f);
                currentTwinklePhase = ColorUtils::remapValue(currentTwinklePhase, 0.0f, 1.0f, -1.0f / twinkleDensityFactor, 1.1f);
                currentTwinklePhase = ColorUtils::clampValue(currentTwinklePhase, -0.5f, 1.1f);
                currentTwinklePhase = std::pow(currentTwinklePhase, 5.0f);
            
                float twinkleMaskModifier = std::pow(ColorUtils::waveCosine(twinkleSweepPosition - static_cast<float>(pixelIteratorIndex) / totalSystemPixelsCount, 0.0f, 7.0f, 0.0f, 1.0f), 20.0f);
                currentTwinklePhase *= twinkleMaskModifier;
                currentTwinklePhase = ColorUtils::clampValue(currentTwinklePhase, -0.3f, 1.0f);
            
                calculatedRedChannel += currentTwinklePhase;
                calculatedGreenChannel += currentTwinklePhase;
                calculatedBlueChannel += currentTwinklePhase;

                int targetVectorBaseIndex = specificTargetPixel.opcIndex * COLOR_CHANNELS_COUNT;
                outgoingNetworkPayloadBuffer[targetVectorBaseIndex]     = ColorUtils::floatToByte(calculatedRedChannel);
                outgoingNetworkPayloadBuffer[targetVectorBaseIndex + 1] = ColorUtils::floatToByte(calculatedGreenChannel);
                outgoingNetworkPayloadBuffer[targetVectorBaseIndex + 2] = ColorUtils::floatToByte(calculatedBlueChannel);
            }

            context.showFrame(outgoingNetworkPayloadBuffer);
        } while (frameTimer.waitForNextFrame(context));
    }

private:
    const std::vector<LedPixel>& layoutPixels;
    std::vector<uint8_t> outgoingNetworkPayloadBuffer;
    std::vector<float> randomizedPixelOffsets;
};

}  // namespace

std::unique_ptr<Effect> makeMiamiEffect(const LedLayout& layout, const EffectArguments&) {
    return std::make_unique<MiamiEffect>(layout);
}
