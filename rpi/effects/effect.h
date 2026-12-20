// effect.h — what every pixelserver effect is built from
//
// An effect is a class with one run() that draws its frames and hands each to
// the context, waiting between them through the context, until the context
// says to stop. pixelserver runs one effect at a time on a thread of its own
// (effectrunner.cpp); the output (pixeloutput.h) shows the newest frame. Its
// animation runs on an EffectClock and its frames on a FrameTimer
// (effectclock.h), so it follows the speed the website sets.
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

// What an effect draws through: the display, the speed the website set, and
// the way to show a frame and to wait for the next one.
class EffectContext {
public:
    virtual ~EffectContext() = default;

    // Shows a frame of RGB bytes in frame order (LedPixel::frameIndex), at most
    // the layout's getFrameBytes(); LEDs past the end of a shorter frame keep
    // what they showed. The bytes are copied, so the effect may reuse the buffer.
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

    // A descriptor that turns readable once the effect is told to stop, for an
    // effect that waits in poll() (the audio effects); -1 when there is none.
    virtual int stopWakeDescriptor() const { return -1; }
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
