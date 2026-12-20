// ledlayout.h — where each LED of a display sits, and where its colour goes
//
// pixelserver parses the LED type (ledtype.txt) once at start, and every effect
// draws on that one copy, which never changes afterwards, so it is read from any
// thread without a lock. A frame holds three bytes (R, G, B) for each frame
// index up to the highest LED's.
//
//   LedLayout layout("16x16grid");
//   std::vector<uint8_t> frame(layout.getFrameBytes(), 0);
//   for (const LedPixel& pixel : layout.getPixels()) frame[pixel.frameByteOffset()] = 255;

#pragma once

#include <cstddef>
#include <string>
#include <vector>

// Bytes per LED in a frame: red, green, blue.
constexpr size_t BYTES_PER_LED = 3;

// One LED: where its colour goes in a frame, and where it sits on the display
// (0-1 across and down; the ring's LEDs lie on circles inside that square).
struct LedPixel {
    int frameIndex;
    float normX;
    float normY;

    // The first of the LED's three bytes in a frame: frameIndex 2 -> 6
    size_t frameByteOffset() const { return static_cast<size_t>(frameIndex) * BYTES_PER_LED; }
};

class LedLayout {
public:
    // Parses a LED type into the layout's geometry: "93ringinv", "93ring",
    // "<strips>x<leds>strips" or "<width>x<height>grid". An unknown or unusable
    // type falls back to the default grid (or strips) and says so.
    explicit LedLayout(const std::string& ledType);

    // The grid the layout spans: 16 x 16 for the ring and a 16x16grid, 60 x 3
    // (LEDs by strips) for 3x60strips.
    int getLogicalWidth() const { return logicalWidth; }
    int getLogicalHeight() const { return logicalHeight; }

    // Width over height of the display, for fitting a picture to it.
    float getTargetAspect() const { return targetAspect; }

    // Every LED, in frame order.
    const std::vector<LedPixel>& getPixels() const { return pixels; }

    // Bytes in one frame: three for every index up to the highest LED's.
    size_t getFrameBytes() const { return frameBytes; }

private:
    // Fills the layout for the LED type.
    void parseLedType(const std::string& ledType);

    // A grid of totalColumns x totalRows LEDs, row after row.
    void setupGrid(int totalColumns, int totalRows);

    // totalStrips strips of ledsPerStrip LEDs, strip after strip.
    void setupStrips(int totalStrips, int ledsPerStrip);

    // The LEDwall's 93-LED ring, its rings from the centre out; shouldInvertX
    // mirrors it for a display seen from behind.
    void setup93Ring(bool shouldInvertX);

    int logicalWidth = 0;
    int logicalHeight = 0;
    float targetAspect = 1.0f;
    std::vector<LedPixel> pixels;
    size_t frameBytes = 0;
};
