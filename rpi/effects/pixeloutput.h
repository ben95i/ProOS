// pixeloutput.h — how pixelserver's frames reach the LEDs
//
// The effect thread publishes each frame into the FrameStore; the output
// thread takes the newest, applies the brightness, fades changes of picture
// in below real speed (opcutils::FrameBlender), dithers, and sends it on:
//
//   fadecandy  to fcserver on 127.0.0.1:7891 over OPC (fcoutput.cpp), as
//              fcproxy did
//   ws281x     to WS2812 LEDs on GPIO 18 through the DMA library
//              (ws281xoutput.cpp), as opcserver did
//
// The brightness and the speed are PixelLevels, set by the control server and
// read by the output and the effects.

#pragma once

#include <atomic>
#include <cstddef>
#include <cstdint>
#include <memory>
#include <mutex>
#include <string>
#include <vector>

// The newest frame an effect showed, handed from the effect thread to the
// output thread. A frame is copied in and out under one short lock; the
// sequence says whether a newer one has come since the output last looked.
//
//   frameStore.publish(frame.data(), frame.size());          // effect thread
//   if (frameStore.takeIfNewer(seenSequence, frame)) { ... }  // output thread
class FrameStore {
public:
    // Keeps a copy of `byteCount` bytes as the newest frame.
    void publish(const uint8_t* frameBytes, size_t byteCount);

    // Copies the newest frame into `frame` (sized to it) when it is newer than
    // `seenSequence`, which it then moves on. False when nothing new has come.
    bool takeIfNewer(uint32_t& seenSequence, std::vector<uint8_t>& frame);

private:
    std::mutex frameMutex;
    std::vector<uint8_t> latestFrame;
    uint32_t sequence = 0;
};

// The brightness and the effect speed, each a level 0-255 the website sets.
struct PixelLevels {
    std::atomic<int> brightness{255};
    std::atomic<int> speed{255};
};

// One output stage. run() drives the LEDs until opcutils::isRunning clears.
class PixelOutput {
public:
    virtual ~PixelOutput() = default;

    // The brightness the LEDs start at: 175 on a Fadecandy, 255 on WS2812s.
    virtual int initialBrightness() const = 0;

    // Shows the newest frame of `frameStore` at the levels in `levels`, frame
    // after frame, until opcutils::isRunning clears.
    virtual void run(FrameStore& frameStore, const PixelLevels& levels) = 0;
};

// The Fadecandy output (fcoutput.cpp). Connects to fcserver when it runs.
std::unique_ptr<PixelOutput> makeFadecandyOutput();

// The WS2812 output (ws281xoutput.cpp) for a grid named like "16x16grid", with
// a power limit 1-255 and a rotation of 0, 90, 180 or 270 degrees. Maps the DMA
// hardware at once, so it is made while still root; throws std::runtime_error
// when the hardware cannot be set up.
std::unique_ptr<PixelOutput> makeWs281xOutput(const std::string& gridGeometry, const std::string& powerLimitText,
                                              const std::string& rotationText);
