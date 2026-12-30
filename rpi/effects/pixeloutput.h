// pixeloutput.h — how pixelserver's frames reach the LEDs
//
// The output thread takes the newest frame from the FrameStore (framestore.h),
// fades changes of picture in below real speed (FrameBlender, frameblender.h),
// applies the brightness, which never goes below MIN_LUMINANCE_FLOOR on either
// output, and sends it on:
//
//   fadecandy  to a Fadecandy board over USB (fcoutput.cpp, fcdevice.h),
//              whose firmware applies the brightness LUT and dithers
//   ws281x     to WS2812 LEDs on GPIO 18 through the DMA library
//              (ws281xoutput.cpp), dithered here (ws281xdither.h)

#pragma once

#include <cstddef>
#include <memory>
#include <string>

#include "framestore.h"
#include "ledlayout.h"
#include "outputsettings.h"

// Range 0.0-0.05 as a fraction of full luminance. The least light either output
// gives: the brightness slider spans MIN_LUMINANCE_FLOOR to 1.0 instead of 0.0 to
// 1.0, so a picture at brightness 0 is dim and never dark, and whatever the status
// says is shown (an effect, a colour) is lit. Above ~0.02 the bottom of the slider
// stops feeling dim at all.
constexpr float MIN_LUMINANCE_FLOOR = 0.008f;

// A slider's share of full light (0-1) raised onto the floor:
// flooredLuminanceScale(0.0f) -> 0.008, flooredLuminanceScale(1.0f) -> 1.0
inline float flooredLuminanceScale(float sliderScale) {
    const float shareAboveFloor = 1.0f - MIN_LUMINANCE_FLOOR;
    return MIN_LUMINANCE_FLOOR + (sliderScale * shareAboveFloor);
}

// One output stage. run() drives the LEDs until a shutdown is asked for.
class PixelOutput {
public:
    virtual ~PixelOutput() = default;

    // The brightness the LEDs start at: 175 on a Fadecandy, 255 on WS2812s.
    virtual int initialBrightness() const = 0;

    // Shows the newest frame of `frameStore` at the levels in `levels`, frame
    // after frame, until isShutdownRequested() (shutdownsignal.h).
    virtual void run(FrameStore& frameStore, const PixelLevels& levels) = 0;
};

// The Fadecandy output (fcoutput.cpp) for a layout, wired by its shape
// (fcdevice.h), with the power limit in `settings` (its rotation is the
// layout's). Opens the board over USB when it runs, and again whenever it is
// plugged back in; throws std::runtime_error for a display the board cannot hold.
std::unique_ptr<PixelOutput> makeFadecandyOutput(const LedLayout& layout, const OutputSettings& settings);

// The WS2812 output (ws281xoutput.cpp) for a layout, with the power limit in
// `settings` (its rotation is the layout's). Maps the DMA hardware at once,
// which needs root; throws std::runtime_error for more LEDs than it takes or
// when the hardware cannot be set up.
std::unique_ptr<PixelOutput> makeWs281xOutput(const LedLayout& layout, const OutputSettings& settings);
