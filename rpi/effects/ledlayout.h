// ledlayout.h — where each LED of a display sits, and where its colour goes
//
// pixelserver parses the LED type (ledtype.txt) once at start, and every effect
// draws on that one copy, which never changes afterwards, so it is read from any
// thread without a lock. A frame holds three bytes (R, G, B) for each frame
// index up to the highest LED's.
//
// The layout is the picture the effects draw. A ring's and strips' frame index
// is the LED's place along its wiring, and a rotation turns their positions; a
// grid's frame index is its place in the (turned) picture, row after row, and
// each output works out which LED shows it (gridPanelPosition()).
//
//   LedLayout layout("16x16grid", 180);
//   std::vector<uint8_t> frame(layout.getFrameBytes(), 0);
//   for (const LedPixel& pixel : layout.getPixels()) frame[pixel.frameByteOffset()] = 255;

#pragma once

#include <cstddef>
#include <string>
#include <vector>

// Bytes per LED in a frame: red, green, blue.
constexpr size_t BYTES_PER_LED = 3;

// What a LED type describes, as the outputs wire it.
enum class LedShapeKind {
    RING,    // the 93-LED ring: columns 93, rows 1
    STRIPS,  // `rows` strips of `columns` LEDs, strip after strip
    GRID,    // a panel `columns` wide and `rows` high, as mounted (before any rotation)
};

struct LedShape {
    LedShapeKind kind;
    int columns;
    int rows;
};

// Where pixel `pictureIndex` of a grid's turned picture (row after row) sits on
// the panel as mounted, `panelWidth` x `panelHeight`, with the picture turned
// `rotationDegrees` clockwise: gridPanelPosition(0, 16, 16, 180, x, y) -> x 15, y 15
void gridPanelPosition(int pictureIndex, int panelWidth, int panelHeight, int rotationDegrees, int& panelX,
                       int& panelY);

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
    // "<strips>x<leds>strips", "<width>x<height>grid" or "<width>x<height>",
    // turned `rotationDegrees` (0, 90, 180 or 270) clockwise. An unknown or
    // unusable type falls back to the default grid (or strips) and says so.
    explicit LedLayout(const std::string& ledType, int rotationDegrees = 0);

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

    // The LED type as parsed, for the outputs' wiring.
    const LedShape& getShape() const { return shape; }

    // The rotation the picture is turned by: 0, 90, 180 or 270.
    int getRotationDegrees() const { return rotationDegrees; }

private:
    // Fills the layout for the LED type.
    void parseLedType(const std::string& ledType);

    // Turns a ring's or strips' LED positions by the rotation, about the centre.
    void rotatePositions();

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
    LedShape shape = {LedShapeKind::GRID, 0, 0};
    int rotationDegrees = 0;
};
