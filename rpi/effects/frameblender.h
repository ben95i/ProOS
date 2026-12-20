// frameblender.h — keeps slow motion smooth, for both outputs
//
// Below real speed an effect still sends 60 frames a second, but one that moves
// in whole steps (a text scroll, a chase, the frames of a video) changes its
// picture only every few hundred milliseconds, which reads as jumps. With
// smoothing on, each change of picture is faded in from what is shown at that
// moment over the time the change before it took, so a fade ends about as the
// next change arrives and the steps run together. An effect that changes every
// frame is faded over one frame, which shows as it was. With smoothing off
// (real speed) frames pass as they are.
//
//   FrameBlender blender;
//   blender.takeFrame(frame, length, now, speedFactor < 1.0);      // per new frame
//   bool stillFading = blender.renderFrame(now, smoothing, output); // per output frame
//
// One thread only: each output calls it from its own loop.

#pragma once

#include <chrono>
#include <cstddef>
#include <cstdint>
#include <vector>

// Range 0.1-5 s. Changes of picture further apart than this are not an effect
// stepping but a new colour, a pause or a new effect, and are shown at once.
// It has to cover the slowest step an effect makes at MIN_SPEED_FACTOR: a 35 ms
// chase step or a 30 fps video frame takes 350 ms at 0.1x.
constexpr double BLEND_LONGEST_STEP_SECONDS = 1.5;
// Range 1.0-3.0. The gamma the blend undoes, so a fade is mixed in light rather
// than in codes: mixed in codes, a dot stepping from one LED to the next dims
// to a fifth of its light halfway, and a slow scroll pulses.
constexpr float BLEND_LIGHT_GAMMA = 2.5f;

class FrameBlender {
public:
    using TimePoint = std::chrono::steady_clock::time_point;

    // Takes the newest frame an effect sent. A frame of another length starts
    // the blender afresh on it; a frame showing the same picture changes nothing.
    void takeFrame(const uint8_t* frame, size_t length, TimePoint now, bool smoothing);

    // Writes the picture to show at `now` into `output` (frameLength() bytes).
    // Returns true while a fade is still running, so the caller renders again
    // next cycle; false once the picture is the newest frame as it was sent.
    bool renderFrame(TimePoint now, bool smoothing, uint8_t* output);

    // Bytes in the frame being shown; 0 before the first frame.
    size_t frameLength() const { return targetFrame.size(); }

    // True while a fade has not ended.
    bool isFading() const { return isFadeRunning; }

private:
    // Writes the fade `progress` (0-1) of the way from fadeFrom to targetFrame.
    void mixFrame(float progress, uint8_t* output) const;

    std::vector<uint8_t> fadeFrom;
    std::vector<uint8_t> targetFrame;
    std::vector<uint8_t> mixScratch;
    TimePoint fadeStart{};
    TimePoint lastChange{};
    double fadeSeconds = 0.0;
    bool isFadeRunning = false;
    bool hasChanged = false;  // lastChange holds a change
};
