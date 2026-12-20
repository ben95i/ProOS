// effectclock.h — an effect's animation time and frame pacing
//
// Every effect keeps its animation on an EffectClock, which runs at the speed
// the website sets (effectspeed.h), and paces its frames with a FrameTimer:
//
//   EffectClock effectClock(context);
//   FrameTimer frameTimer(FRAME_PERIOD_60_FPS);
//   do {
//       double animationSeconds = effectClock.elapsedSeconds();
//       ... draw and show a frame ...
//   } while (frameTimer.waitForNextFrame(context));

#pragma once

#include <chrono>

#include "effect.h"

// One frame at 60 frames a second, the rate most effects draw at.
constexpr std::chrono::nanoseconds FRAME_PERIOD_60_FPS(1000000000LL / 60);

// An effect's animation time: real time run at the speed the website sets, so
// the speed slider slows the animation down while the effect keeps drawing at
// its full frame rate. Each read adds the real time since the last read at the
// speed of that moment, so a change of speed changes how fast the time runs
// without making it jump.
//
//   EffectClock effectClock(context);
//   double animationSeconds = effectClock.elapsedSeconds();  // in place of steady_clock
class EffectClock {
public:
    explicit EffectClock(const EffectContext& speedSourceContext);

    // Animation seconds since the clock was made; call once per frame. At real
    // speed it is the real time since then, as steady_clock gives it.
    double elapsedSeconds();

    // The speed now, as a factor of real speed: 1.0 is real time.
    double speedFactor() const { return speedSource.speedFactor(); }

    // The real seconds that `animationSeconds` of animation take at the speed
    // now: realSecondsFor(1.0) -> 2.0 at half speed. For timing a wake-up.
    double realSecondsFor(double animationSeconds) const;

private:
    const EffectContext& speedSource;
    SteadyClock::time_point lastReadTime;
    double animationSeconds;
};

// Paces an effect's frames at a steady rate on a fixed grid: each frame is due
// one period after the one before. A frame that comes late is drawn at once and
// the grid kept, so the next frame is back on time; periods missed altogether
// are skipped rather than drawn in a rush.
//
//   FrameTimer frameTimer(FRAME_PERIOD_60_FPS);
//   do { ... draw and show a frame ... } while (frameTimer.waitForNextFrame(context));
class FrameTimer {
public:
    explicit FrameTimer(SteadyClock::duration framePeriod);

    // Waits until the next frame is due. False once the effect is told to stop.
    bool waitForNextFrame(EffectContext& context);

private:
    SteadyClock::duration period;
    SteadyClock::time_point nextFrameDeadline;
};
