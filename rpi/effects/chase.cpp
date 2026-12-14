// chase.cpp — one white dot stepping along the LEDs in order

#include "effect.h"

#include <algorithm>
#include <cmath>
#include <stdexcept>
#include <vector>

namespace {

constexpr int COLOR_CHANNELS_COUNT = 3;
// how long the dot rests on each LED at real speed
constexpr int CHASE_SLEEP_MILLISECONDS = 35;

class ChaseEffect : public Effect {
public:
    explicit ChaseEffect(const LedLayout& layout)
        : totalPixels(static_cast<int>(layout.getPixels().size())),
          outgoingNetworkPayloadBuffer(static_cast<size_t>(totalPixels) * COLOR_CHANNELS_COUNT, 0) {
        if (totalPixels == 0) {
            throw std::invalid_argument("layout has no LEDs");
        }
    }

    // The dot's LED is worked out from the effect clock, which runs at the
    // speed the website sets, so the chase slows down with it. Frames go out at
    // 60 a second between steps, as in textscroll, so a step lands on time
    // whatever the speed and the output sees a steady stream.
    void run(EffectContext& context) override {
        EffectClock effectClock(context);
        const double stepSeconds = static_cast<double>(CHASE_SLEEP_MILLISECONDS) / 1000.0;
        FrameTimer frameTimer(FRAME_PERIOD_60_FPS);

        do {
            const double animationSeconds = effectClock.elapsedSeconds();
            const double completedSteps = std::floor(animationSeconds / stepSeconds);
            const long long stepCount = static_cast<long long>(completedSteps);
            const int activeLedIndex = static_cast<int>(stepCount % totalPixels);

            // Clear previous frame
            std::fill(outgoingNetworkPayloadBuffer.begin(), outgoingNetworkPayloadBuffer.end(), 0);

            // Set the current pixel to White (R+G+B)
            const int baseVectorIndex = activeLedIndex * COLOR_CHANNELS_COUNT;
            outgoingNetworkPayloadBuffer[baseVectorIndex] = 255;      // Red
            outgoingNetworkPayloadBuffer[baseVectorIndex + 1] = 255;  // Green
            outgoingNetworkPayloadBuffer[baseVectorIndex + 2] = 255;  // Blue

            context.showFrame(outgoingNetworkPayloadBuffer);
        } while (frameTimer.waitForNextFrame(context));
    }

private:
    const int totalPixels;
    std::vector<uint8_t> outgoingNetworkPayloadBuffer;
};

}  // namespace

std::unique_ptr<Effect> makeChaseEffect(const LedLayout& layout, const EffectArguments&) {
    return std::make_unique<ChaseEffect>(layout);
}
