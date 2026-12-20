// pixeloutput.h — how pixelserver's frames reach the LEDs
//
// The output thread takes the newest frame from the FrameStore (framestore.h),
// fades changes of picture in below real speed (FrameBlender, frameblender.h),
// applies the brightness and sends it on:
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

// The Fadecandy output (fcoutput.cpp) for a LED type with a board layout
// (fcdevice.cpp) and frames of `frameBytes` bytes. Opens the board over USB
// when it runs, and again whenever it is plugged back in; throws
// std::runtime_error for a LED type with no layout.
std::unique_ptr<PixelOutput> makeFadecandyOutput(const std::string& ledType, size_t frameBytes);

// The WS2812 output (ws281xoutput.cpp) for a grid named like "16x16grid", with
// a power limit 1-255 and a rotation of 0, 90, 180 or 270 degrees. Maps the DMA
// hardware at once, which needs root; throws std::runtime_error when the
// hardware cannot be set up.
std::unique_ptr<PixelOutput> makeWs281xOutput(const std::string& gridGeometry, const std::string& powerLimitText,
                                              const std::string& rotationText);
