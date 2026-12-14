#pragma once

#include <cstddef>
#include <string>
#include <vector>

// --- CONSTANTS ---
constexpr float DEFAULT_ASPECT_RATIO = 1.0f;
constexpr float CENTER_COORDINATE = 0.5f;
constexpr float MAX_RING_RADIUS = 0.48f;
constexpr float FULL_CIRCLE_RADIANS = 2.0f * 3.14159265358979323846f;
constexpr float INVERT_MAX_VALUE = 1.0f;

// Represents a single LED pixel's routing and physical coordinate data
struct LedPixel {
    int opcIndex;
    float normX;
    float normY;
};

// The LEDs of one display: where each one sits and where its colour goes in a
// frame. pixelserver parses it once at start from the LED type (ledtype.txt) and
// every effect draws on that one copy, which never changes afterwards, so it is
// read from any thread without a lock.
//
//   LedLayout layout("16x16grid");
//   std::vector<uint8_t> frame(layout.getFrameBytes(), 0);
//   for (const LedPixel& pixel : layout.getPixels()) frame[pixel.opcIndex * 3] = 255;
class LedLayout {
public:
    /**
     * Parses a LED type into the layout's geometry. An unknown or unusable type
     * falls back to the default grid (or strips) and says so.
     * @param layoutArgument The LED type (e.g., "93ringinv", "8x8grid", "3x60strips")
     */
    explicit LedLayout(const std::string& layoutArgument);

    int getLogicalWidth() const { return logicalWidth; }
    int getLogicalHeight() const { return logicalHeight; }
    float getTargetAspect() const { return targetAspect; }
    const std::vector<LedPixel>& getPixels() const { return pixels; }

    // Bytes in one frame: three for every index up to the highest LED's.
    size_t getFrameBytes() const { return frameBytes; }

private:
    int logicalWidth = 0;
    int logicalHeight = 0;
    float targetAspect = DEFAULT_ASPECT_RATIO;
    std::vector<LedPixel> pixels;
    size_t frameBytes = 0;

    void parseArgument(const std::string& layoutArgument);

    /**
     * Initializes a standard 2D grid layout.
     */
    void setupGrid(int totalColumns, int totalRows);

    /**
     * Initializes a layout of multiple parallel strips.
     */
    void setupStrips(int totalStrips, int ledsPerStrip);

    /**
     * Initializes the custom 93-LED ring layout.
     * * @param shouldInvertX If true, mirrors the X coordinates for wall projection.
     */
    void setup93Ring(bool shouldInvertX);
};
