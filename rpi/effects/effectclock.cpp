// effectclock.cpp — an effect's animation time and frame pacing (see effectclock.h)

#include "effectclock.h"

EffectClock::EffectClock(const EffectContext& speedSourceContext)
    : speedSource(speedSourceContext),
      lastReadTime(SteadyClock::now()),
      animationSeconds(0.0) {}

double EffectClock::elapsedSeconds() {
    const auto readTime = SteadyClock::now();
    const double realSecondsSinceLastRead =
        std::chrono::duration<double>(readTime - lastReadTime).count();
    lastReadTime = readTime;
    const double animationSecondsSinceLastRead = realSecondsSinceLastRead * speedFactor();
    animationSeconds = animationSeconds + animationSecondsSinceLastRead;
    return animationSeconds;
}

double EffectClock::realSecondsFor(double animationSecondsToRun) const {
    return animationSecondsToRun / speedFactor();
}

FrameTimer::FrameTimer(SteadyClock::duration framePeriod)
    : period(framePeriod),
      nextFrameDeadline(SteadyClock::now()) {}

bool FrameTimer::waitForNextFrame(EffectContext& context) {
    nextFrameDeadline += period;
    const auto rightNow = SteadyClock::now();
    if (nextFrameDeadline < rightNow) {
        // Late: skip the whole periods already gone, staying on the grid, and
        // draw at once (the deadline is now at most one period behind).
        const SteadyClock::duration lateness = rightNow - nextFrameDeadline;
        const auto missedPeriods = lateness / period;
        nextFrameDeadline += missedPeriods * period;
    }
    return context.sleepUntil(nextFrameDeadline);
}
