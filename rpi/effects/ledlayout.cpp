// ledlayout.cpp — where each LED of a display sits (see ledlayout.h)

#include "ledlayout.h"

#include <cmath>
#include <cstdio>
#include <iostream>
#include <utility>

namespace {

constexpr float DEFAULT_ASPECT_RATIO = 1.0f;
constexpr float CENTER_COORDINATE = 0.5f;
constexpr float MAX_RING_RADIUS = 0.48f;
constexpr float FULL_CIRCLE_RADIANS = 2.0f * 3.14159265358979323846f;
constexpr float INVERT_MAX_VALUE = 1.0f;

// The ring's picture is turned half a turn, so it shows the right way up as mounted.
constexpr float RING_ROTATION_RADIANS = FULL_CIRCLE_RADIANS / 2.0f;
// The ring's logical grid, which grid-drawn effects draw on.
constexpr int RING_LOGICAL_SIZE = 16;

// The defaults for a LED type that cannot be read.
constexpr int DEFAULT_STRIP_COUNT = 8;
constexpr int DEFAULT_LEDS_PER_STRIP = 60;
constexpr int DEFAULT_GRID_WIDTH = 8;
constexpr int DEFAULT_GRID_HEIGHT = 8;

// A frame holds at most 65535 bytes, 21845 RGB pixels, so a byte offset in it
// fits in 16 bits (the Fadecandy output keeps its offsets that way).
constexpr int MAX_LAYOUT_LED_COUNT = 21845;

// One ring of the 93-LED ring: its first frame index and how many LEDs it has.
struct RingDefinition {
    int startingIndex;
    int ledCount;
};

// The 93-LED ring's rings, from the centre out.
const RingDefinition RING_93_RINGS[] = {
    {0, 1},    // ring 0: index 0
    {1, 8},    // ring 1: indices 1-8
    {9, 12},   // ring 2: indices 9-20
    {21, 16},  // ring 3: indices 21-36
    {37, 24},  // ring 4: indices 37-60
    {61, 32},  // ring 5: indices 61-92
};

// A zero or negative size divides by zero in the coordinate maths, and an absurd
// one tries to allocate millions of pixels. Either way the default is used.
// isUsableLayoutSize(16, 16) -> true, isUsableLayoutSize(0, 8) -> false
bool isUsableLayoutSize(int firstDimension, int secondDimension) {
    if (firstDimension < 1 || secondDimension < 1) {
        return false;
    }
    if (firstDimension > MAX_LAYOUT_LED_COUNT || secondDimension > MAX_LAYOUT_LED_COUNT) {
        return false;
    }
    return (firstDimension * secondDimension) <= MAX_LAYOUT_LED_COUNT;
}

// Where LED `ledIndex` of `ledCount` sits along one axis, 0-1 from the first to
// the last; a lone LED sits in the middle: normalizedPosition(15, 16) -> 1.0f
float normalizedPosition(int ledIndex, int ledCount) {
    if (ledCount <= 1) {
        return CENTER_COORDINATE;
    }
    float ledIndexFloat = static_cast<float>(ledIndex);
    int maxLedIndex = ledCount - 1;
    float maxLedIndexFloat = static_cast<float>(maxLedIndex);
    return ledIndexFloat / maxLedIndexFloat;
}

}  // namespace

void gridPanelPosition(int pictureIndex, int panelWidth, int panelHeight, int rotationDegrees, int& panelX,
                       int& panelY) {
    const bool isQuarterTurn = (rotationDegrees == 90 || rotationDegrees == 270);
    const int pictureWidth = isQuarterTurn ? panelHeight : panelWidth;
    const int pictureX = pictureIndex % pictureWidth;
    const int pictureY = pictureIndex / pictureWidth;
    switch (rotationDegrees) {
        case 90:
            panelX = (panelWidth - 1) - pictureY;
            panelY = pictureX;
            break;
        case 180:
            panelX = (panelWidth - 1) - pictureX;
            panelY = (panelHeight - 1) - pictureY;
            break;
        case 270:
            panelX = pictureY;
            panelY = (panelHeight - 1) - pictureX;
            break;
        default:
            panelX = pictureX;
            panelY = pictureY;
            break;
    }
}

LedLayout::LedLayout(const std::string& ledType, int rotation) : rotationDegrees(rotation) {
    parseLedType(ledType);

    int highestFrameIndex = -1;
    for (const LedPixel& pixel : pixels) {
        if (pixel.frameIndex > highestFrameIndex) {
            highestFrameIndex = pixel.frameIndex;
        }
    }
    const size_t indexCount = static_cast<size_t>(highestFrameIndex + 1);
    frameBytes = indexCount * BYTES_PER_LED;
}

void LedLayout::parseLedType(const std::string& ledType) {
    bool isStandardRing = (ledType == "93ring");
    bool isInvertedRing = (ledType == "93ringinv");
    bool containsStrips = (ledType.find("strips") != std::string::npos);
    bool containsGrid = (ledType.find("grid") != std::string::npos);

    const bool isQuarterTurn = (rotationDegrees == 90 || rotationDegrees == 270);

    if (isStandardRing == true || isInvertedRing == true) {
        setup93Ring(isInvertedRing);
        shape = {LedShapeKind::RING, static_cast<int>(pixels.size()), 1};
        rotatePositions();
        return;
    }
    if (containsStrips == true) {
        int parsedStripsCount = DEFAULT_STRIP_COUNT;
        int parsedLedsPerStrip = DEFAULT_LEDS_PER_STRIP;
        std::sscanf(ledType.c_str(), "%dx%dstrips", &parsedStripsCount, &parsedLedsPerStrip);
        if (isUsableLayoutSize(parsedStripsCount, parsedLedsPerStrip) == false) {
            std::cerr << "Invalid layout '" << ledType << "', using the default strips\n";
            parsedStripsCount = DEFAULT_STRIP_COUNT;
            parsedLedsPerStrip = DEFAULT_LEDS_PER_STRIP;
        }
        setupStrips(parsedStripsCount, parsedLedsPerStrip);
        shape = {LedShapeKind::STRIPS, parsedLedsPerStrip, parsedStripsCount};
        rotatePositions();
        return;
    }

    int parsedWidth = DEFAULT_GRID_WIDTH;
    int parsedHeight = DEFAULT_GRID_HEIGHT;
    if (containsGrid == true) {
        std::sscanf(ledType.c_str(), "%dx%dgrid", &parsedWidth, &parsedHeight);
    } else {
        std::sscanf(ledType.c_str(), "%dx%d", &parsedWidth, &parsedHeight);
    }
    if (isUsableLayoutSize(parsedWidth, parsedHeight) == false) {
        std::cerr << "Invalid layout '" << ledType << "', using the default grid\n";
        parsedWidth = DEFAULT_GRID_WIDTH;
        parsedHeight = DEFAULT_GRID_HEIGHT;
    }
    shape = {LedShapeKind::GRID, parsedWidth, parsedHeight};
    // The effects draw the picture as it is seen: a quarter turn swaps its sides.
    if (isQuarterTurn == true) {
        setupGrid(parsedHeight, parsedWidth);
    } else {
        setupGrid(parsedWidth, parsedHeight);
    }
}

void LedLayout::rotatePositions() {
    if (rotationDegrees == 0) {
        return;
    }
    // An LED at (x, y) on the display shows the picture turned clockwise, so it
    // reads the picture where the turn takes it back to.
    for (LedPixel& pixel : pixels) {
        const float displayX = pixel.normX;
        const float displayY = pixel.normY;
        if (rotationDegrees == 90) {
            pixel.normX = displayY;
            pixel.normY = INVERT_MAX_VALUE - displayX;
        } else if (rotationDegrees == 180) {
            pixel.normX = INVERT_MAX_VALUE - displayX;
            pixel.normY = INVERT_MAX_VALUE - displayY;
        } else {
            pixel.normX = INVERT_MAX_VALUE - displayY;
            pixel.normY = displayX;
        }
    }
    const bool isQuarterTurn = (rotationDegrees == 90 || rotationDegrees == 270);
    if (isQuarterTurn == true) {
        std::swap(logicalWidth, logicalHeight);
        const float logicalWidthFloat = static_cast<float>(logicalWidth);
        const float logicalHeightFloat = static_cast<float>(logicalHeight);
        targetAspect = logicalWidthFloat / logicalHeightFloat;
    }
}

void LedLayout::setupGrid(int totalColumns, int totalRows) {
    pixels.clear();
    logicalWidth = totalColumns;
    logicalHeight = totalRows;

    float floatColumns = static_cast<float>(totalColumns);
    float floatRows = static_cast<float>(totalRows);
    targetAspect = floatColumns / floatRows;

    for (int rowIndex = 0; rowIndex < totalRows; rowIndex++) {
        for (int columnIndex = 0; columnIndex < totalColumns; columnIndex++) {
            LedPixel gridPixel;
            int rowOffset = rowIndex * totalColumns;
            gridPixel.frameIndex = rowOffset + columnIndex;
            gridPixel.normX = normalizedPosition(columnIndex, totalColumns);
            gridPixel.normY = normalizedPosition(rowIndex, totalRows);
            pixels.push_back(gridPixel);
        }
    }
    std::cout << "Initialized " << totalColumns << " columns and " << totalRows << " rows of LEDs\n";
}

void LedLayout::setupStrips(int totalStrips, int ledsPerStrip) {
    pixels.clear();
    logicalWidth = ledsPerStrip;
    logicalHeight = totalStrips;

    float floatLedsPerStrip = static_cast<float>(ledsPerStrip);
    float floatTotalStrips = static_cast<float>(totalStrips);
    targetAspect = floatLedsPerStrip / floatTotalStrips;

    for (int stripIndex = 0; stripIndex < totalStrips; stripIndex++) {
        for (int ledIndex = 0; ledIndex < ledsPerStrip; ledIndex++) {
            LedPixel stripPixel;
            int stripOffset = stripIndex * ledsPerStrip;
            stripPixel.frameIndex = stripOffset + ledIndex;
            stripPixel.normX = normalizedPosition(ledIndex, ledsPerStrip);
            stripPixel.normY = normalizedPosition(stripIndex, totalStrips);
            pixels.push_back(stripPixel);
        }
    }
    std::cout << "Initialized " << totalStrips << " strips of " << ledsPerStrip << " LEDs\n";
}

void LedLayout::setup93Ring(bool shouldInvertX) {
    pixels.clear();
    logicalWidth = RING_LOGICAL_SIZE;
    logicalHeight = RING_LOGICAL_SIZE;
    targetAspect = DEFAULT_ASPECT_RATIO;

    const int totalRings = static_cast<int>(sizeof(RING_93_RINGS) / sizeof(RING_93_RINGS[0]));
    for (int ringIndex = 0; ringIndex < totalRings; ringIndex++) {
        float ringFloat = static_cast<float>(ringIndex);
        int maxRingIndex = totalRings - 1;
        float maxRingFloat = static_cast<float>(maxRingIndex);
        float ringRatio = ringFloat / maxRingFloat;
        float ringRadius = ringRatio * MAX_RING_RADIUS;

        const RingDefinition& ring = RING_93_RINGS[ringIndex];
        float floatRingLedCount = static_cast<float>(ring.ledCount);

        for (int ledIndex = 0; ledIndex < ring.ledCount; ledIndex++) {
            float floatLedIndex = static_cast<float>(ledIndex);
            float angleRatio = floatLedIndex / floatRingLedCount;
            float angleRadians = (angleRatio * FULL_CIRCLE_RADIANS) + RING_ROTATION_RADIANS;

            LedPixel ringPixel;
            ringPixel.frameIndex = ring.startingIndex + ledIndex;

            float cosineValue = std::cos(angleRadians);
            float xOffset = ringRadius * cosineValue;
            float baseNormalizedX = CENTER_COORDINATE + xOffset;
            if (shouldInvertX == true) {
                ringPixel.normX = INVERT_MAX_VALUE - baseNormalizedX;
            } else {
                ringPixel.normX = baseNormalizedX;
            }

            float sineValue = std::sin(angleRadians);
            float yOffset = ringRadius * sineValue;
            ringPixel.normY = CENTER_COORDINATE + yOffset;

            pixels.push_back(ringPixel);
        }
    }

    if (shouldInvertX == true) {
        std::cout << "Initialized an inverted ring of 93 LEDs for projection\n";
    } else {
        std::cout << "Initialized a standard ring of 93 LEDs\n";
    }
}
