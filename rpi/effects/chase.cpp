// chase.cpp — one white dot stepping along the LEDs in order
//
// The dot rests CHASE_STEP_MILLISECONDS on each LED at real speed. Its place is
// worked out from the effect clock, so the chase slows with the speed, while
// frames still go out 60 times a second: a step lands on time whatever the
// speed, and the output sees a steady stream.

#include "effect.h"
#include "effectclock.h"
#include "ledframe.h"

#include <cmath>
#include <stdexcept>
#include <vector>

namespace {

// how long the dot rests on each LED at real speed
constexpr int CHASE_STEP_MILLISECONDS = 35;
constexpr RgbColor DOT_COLOR = {255, 255, 255};

class ChaseEffect : public Effect {
public:
    // Throws std::invalid_argument for a layout with no LEDs.
    explicit ChaseEffect(const LedLayout& layout) : layoutPixels(layout.getPixels()), frame(layout) {
        if (layoutPixels.empty() == true) {
            throw std::invalid_argument("layout has no LEDs");
        }
    }

    void run(EffectContext& context) override {
        EffectClock effectClock(context);
        const double stepSeconds = static_cast<double>(CHASE_STEP_MILLISECONDS) / 1000.0;
        const long long ledCount = static_cast<long long>(layoutPixels.size());
        FrameTimer frameTimer(FRAME_PERIOD_60_FPS);

        do {
            const double animationSeconds = effectClock.elapsedSeconds();
            const double completedSteps = std::floor(animationSeconds / stepSeconds);
            const long long stepCount = static_cast<long long>(completedSteps);
            const size_t activeLedIndex = static_cast<size_t>(stepCount % ledCount);

            frame.clear();
            frame.setLed(layoutPixels[activeLedIndex], DOT_COLOR);
            context.showFrame(frame.bytes());
        } while (frameTimer.waitForNextFrame(context));
    }

private:
    const std::vector<LedPixel>& layoutPixels;
    LedFrame frame;
};

}  // namespace

std::unique_ptr<Effect> makeChaseEffect(const LedLayout& layout, const EffectArguments&) {
    return std::make_unique<ChaseEffect>(layout);
}
