// effect.h — what every pixelserver effect is built from
//
// An effect is a class with one run() that draws its frames and hands each to
// the context, waiting between them through the context, until the context
// says to stop. pixelserver runs one effect at a time on a thread of its own
// (effectrunner.cpp); the output (pixeloutput.h) shows the newest frame.
//
//   class BlinkEffect : public Effect {
//   public:
//       explicit BlinkEffect(const LedLayout& layout) : frame(layout.getFrameBytes(), 0) {}
//       void run(EffectContext& context) override {
//           EffectClock effectClock(context);
//           FrameTimer frameTimer(FRAME_PERIOD_60_FPS);
//           do {
//               ... draw `frame` at effectClock.elapsedSeconds() ...
//               context.showFrame(frame);
//           } while (frameTimer.waitForNextFrame(context));
//       }
//   private:
//       std::vector<uint8_t> frame;
//   };
//
// An effect is made by its factory (EFFECT_FACTORIES, effects.cpp), which may
// throw std::invalid_argument for arguments it cannot use; the effect then never
// starts and whatever was showing carries on.

#pragma once

#include <chrono>
#include <cstddef>
#include <cstdint>
#include <map>
#include <memory>
#include <string>
#include <vector>

#include "ledlayout.h"

using SteadyClock = std::chrono::steady_clock;

// One frame at 60 frames a second, the rate most effects draw at.
constexpr std::chrono::nanoseconds FRAME_PERIOD_60_FPS(1000000000LL / 60);

// What an effect draws through: the display, the speed the website set, and
// the way to show a frame and to wait for the next one.
class EffectContext {
public:
    virtual ~EffectContext() = default;

    // Shows a frame of RGB bytes in LED (OPC) order, at most the layout's
    // getFrameBytes(); LEDs past its end stay dark. The bytes are copied, so the
    // effect may reuse the buffer.
    virtual void showFrame(const uint8_t* frameBytes, size_t byteCount) = 0;

    // The same, for a whole buffer: context.showFrame(frame)
    void showFrame(const std::vector<uint8_t>& frame) {
        showFrame(frame.data(), frame.size());
    }

    // Waits until `wakeTime`. Returns false at once, or as soon as it happens,
    // when the effect is told to stop; run() then returns.
    virtual bool sleepUntil(SteadyClock::time_point wakeTime) = 0;

    // True once the effect has been told to stop.
    virtual bool stopRequested() const = 0;

    // The speed the website set, as a factor of real speed: 1.0 is real time,
    // 0.5 half speed (effectspeed.h).
    virtual double speedFactor() const = 0;
};

// One pixelserver effect: see the top of this file.
class Effect {
public:
    virtual ~Effect() = default;

    // Draws frames until the context says to stop. Returning while not told to
    // stop means the effect ended on its own, and its last frame stays shown.
    virtual void run(EffectContext& context) = 0;
};

// An effect's named arguments, as the control API passed them:
// play?name=textscroll&text=Hi&color=FF0000 -> { "text": "Hi", "color": "FF0000" }
class EffectArguments {
public:
    EffectArguments() = default;
    explicit EffectArguments(std::map<std::string, std::string> namedValues)
        : values(std::move(namedValues)) {}

    // The argument's text, or `fallback` when it was not given:
    // text("font", "5x7") -> "8x8"
    std::string text(const std::string& name, const std::string& fallback = "") const;

private:
    std::map<std::string, std::string> values;
};

// Makes an effect for a display from its arguments; throws
// std::invalid_argument when they cannot be used.
using EffectFactory = std::unique_ptr<Effect> (*)(const LedLayout& layout,
                                                  const EffectArguments& arguments);

// Finds an effect's factory by its name in the website's LED_EFFECTS:
// findEffectFactory("maze") -> makeMazeEffect, findEffectFactory("nope") -> nullptr
EffectFactory findEffectFactory(const std::string& effectName);

// Makes the effect that plays a video file on the pixels in a loop (video.cpp):
// makeVideoEffect(layout, "/opt/rpi/effects/videos/fire.mp4")
std::unique_ptr<Effect> makeVideoEffect(const LedLayout& layout, const std::string& videoPath);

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

// Paces an effect's frames at a steady rate: each frame is due one period
// after the one before, and a frame that comes late starts the count again
// from now rather than hurrying to catch up.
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
