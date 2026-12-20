// stripes.cpp — colour waves across the display with a white spark running
// along the LEDs in order

#include "colormath.h"
#include "effect.h"
#include "effectclock.h"
#include "ledframe.h"

#include <algorithm>
#include <cmath>
#include <vector>

namespace {

// 1000 / 60 whole milliseconds, so 62.5 frames a second, as the program before
constexpr std::chrono::milliseconds STRIPES_FRAME_PERIOD(1000 / 60);

// One colour wave every WAVE_PERIOD_SECONDS; the spark runs SPARK_LEDS_PER_SECOND.
constexpr double WAVE_PERIOD_SECONDS = 4.0;
constexpr double SPARK_LEDS_PER_SECOND = 80.0;
// The waves' brightest level, before the contrast stretch.
constexpr float WAVE_PEAK_LEVEL = 0.7f;
// The contrast stretch around mid grey.
constexpr float CONTRAST_CENTER = 0.5f;
constexpr float CONTRAST_MULTIPLIER = 2.0f;
// The spark's half width, in LEDs, and how hard it saturates to white.
constexpr float SPARK_RADIUS_LEDS = 8.0f;
constexpr float SPARK_GAIN = 2.0f;

class StripesEffect : public Effect {
public:
    explicit StripesEffect(const LedLayout& layout) : layoutPixels(layout.getPixels()), frame(layout) {}

    void run(EffectContext& context) override {
        const int ledCount = static_cast<int>(layoutPixels.size());
        const float ledCountFloat = static_cast<float>(ledCount);
        // the animation's time, run at the speed the website sets
        EffectClock effectClock(context);
        FrameTimer frameTimer(STRIPES_FRAME_PERIOD);

        do {
            // Kept as a double and wrapped before narrowing: a float running total loses
            // its fine steps after about a day, which made the animation visibly jerky.
            const double elapsedSeconds = effectClock.elapsedSeconds();
            const float colorWavePhase = static_cast<float>(std::fmod(elapsedSeconds / WAVE_PERIOD_SECONDS, 1.0));
            const double sparkTravel = elapsedSeconds * SPARK_LEDS_PER_SECOND;
            const float sparkPosition = static_cast<float>(std::fmod(sparkTravel, static_cast<double>(ledCount)));
            // The blue wave sits at coordinate 0 for every LED, so it is one level a frame.
            const float blueWaveLevel = colormath::waveCosine(0.0f, colorWavePhase, 1.0f, 0.0f, WAVE_PEAK_LEVEL);

            for (int ledIndex = 0; ledIndex < ledCount; ++ledIndex) {
                const LedPixel& pixel = layoutPixels[ledIndex];

                float redLevel = colormath::waveCosine(pixel.normX, colorWavePhase, 1.0f, 0.0f, WAVE_PEAK_LEVEL);
                float greenLevel = colormath::waveCosine(pixel.normY, colorWavePhase, 1.0f, 0.0f, WAVE_PEAK_LEVEL);
                float blueLevel = blueWaveLevel;
                colormath::applyContrast(redLevel, greenLevel, blueLevel, CONTRAST_CENTER, CONTRAST_MULTIPLIER);

                // a moving white spark showing the LEDs' order
                const float ledPosition = static_cast<float>(ledIndex);
                const float sparkDistance = colormath::modularDistance(ledPosition, sparkPosition, ledCountFloat);
                const float sparkFalloff = (SPARK_RADIUS_LEDS - sparkDistance) / SPARK_RADIUS_LEDS;
                const float sparkLevel = std::max(0.0f, sparkFalloff);
                const float sparkBoost = std::min(1.0f, sparkLevel * SPARK_GAIN);

                redLevel += sparkBoost;
                greenLevel += sparkBoost;
                blueLevel += sparkBoost;

                const RgbColor ledColor = {colormath::floatToByte(redLevel), colormath::floatToByte(greenLevel),
                                           colormath::floatToByte(blueLevel)};
                frame.setLed(pixel, ledColor);
            }

            context.showFrame(frame.bytes());
        } while (frameTimer.waitForNextFrame(context));
    }

private:
    const std::vector<LedPixel>& layoutPixels;
    LedFrame frame;
};

}  // namespace

std::unique_ptr<Effect> makeStripesEffect(const LedLayout& layout, const EffectArguments&) {
    return std::make_unique<StripesEffect>(layout);
}
