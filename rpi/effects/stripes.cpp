// stripes.cpp — colour waves across the display with a white spark running
// along the LEDs in order

#include "colorutils.h"
#include "effect.h"

#include <algorithm>
#include <cmath>
#include <vector>

namespace {

// 1000 / 60 whole milliseconds, so 62.5 frames a second, as the program before
constexpr std::chrono::milliseconds STRIPES_FRAME_PERIOD(1000 / 60);
constexpr int COLOR_CHANNELS_COUNT = 3;

class StripesEffect : public Effect {
public:
    explicit StripesEffect(const LedLayout& layout)
        : layoutPixels(layout.getPixels()),
          outgoingNetworkPayloadBuffer(layout.getFrameBytes(), 0) {}

    void run(EffectContext& context) override {
        const int totalSystemPixels = static_cast<int>(layoutPixels.size());
        // the animation's time, run at the speed the website sets
        EffectClock effectClock(context);
        FrameTimer frameTimer(STRIPES_FRAME_PERIOD);

        do {
            // Kept as a double and wrapped before narrowing: a float running total loses
            // its fine steps after about a day, which made the animation visibly jerky.
            double elapsedSecondsCount = effectClock.elapsedSeconds();
            float colorWavePhase = static_cast<float>(std::fmod(elapsedSecondsCount / 4.0, 1.0));
            float activeSparkIndexTracker = static_cast<float>(std::fmod(elapsedSecondsCount * 80.0, static_cast<double>(totalSystemPixels)));

            std::fill(outgoingNetworkPayloadBuffer.begin(), outgoingNetworkPayloadBuffer.end(), 0);

            for (int pixelIteratorIndex = 0; pixelIteratorIndex < totalSystemPixels; ++pixelIteratorIndex) {
                const LedPixel& specificTargetPixel = layoutPixels[pixelIteratorIndex];

                float calculatedRedChannel = ColorUtils::waveCosine(specificTargetPixel.normX, colorWavePhase, 1.0f, 0.0f, 0.7f);
                float calculatedGreenChannel = ColorUtils::waveCosine(specificTargetPixel.normY, colorWavePhase, 1.0f, 0.0f, 0.7f);
                float calculatedBlueChannel = ColorUtils::waveCosine(0.0f, colorWavePhase, 1.0f, 0.0f, 0.7f);

                ColorUtils::applyContrast(calculatedRedChannel, calculatedGreenChannel, calculatedBlueChannel, 0.5f, 2.0f);

                // Make a moving white dot showing pixel index sequence
                float structuralSparkRadius = 8.0f;
                float derivedSparkValue = std::max(0.0f, (structuralSparkRadius - ColorUtils::modularDistance(static_cast<float>(pixelIteratorIndex), activeSparkIndexTracker, static_cast<float>(totalSystemPixels))) / structuralSparkRadius);
                derivedSparkValue = std::min(1.0f, derivedSparkValue * 2.0f);

                calculatedRedChannel += derivedSparkValue;
                calculatedGreenChannel += derivedSparkValue;
                calculatedBlueChannel += derivedSparkValue;

                int targetVectorBaseIndex = specificTargetPixel.opcIndex * COLOR_CHANNELS_COUNT;
                outgoingNetworkPayloadBuffer[targetVectorBaseIndex] = ColorUtils::floatToByte(calculatedRedChannel);
                outgoingNetworkPayloadBuffer[targetVectorBaseIndex + 1] = ColorUtils::floatToByte(calculatedGreenChannel);
                outgoingNetworkPayloadBuffer[targetVectorBaseIndex + 2] = ColorUtils::floatToByte(calculatedBlueChannel);
            }

            context.showFrame(outgoingNetworkPayloadBuffer);
        } while (frameTimer.waitForNextFrame(context));
    }

private:
    const std::vector<LedPixel>& layoutPixels;
    std::vector<uint8_t> outgoingNetworkPayloadBuffer;
};

}  // namespace

std::unique_ptr<Effect> makeStripesEffect(const LedLayout& layout, const EffectArguments&) {
    return std::make_unique<StripesEffect>(layout);
}
