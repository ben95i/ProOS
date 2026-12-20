// ledframe.cpp — frames, grid canvases and their maps to the LEDs (see ledframe.h)

#include "ledframe.h"

#include <algorithm>
#include <cstdlib>

int gridDimensionFor(int logicalDimension, int fallbackDimension) {
    int requestedDimension = fallbackDimension;
    if (logicalDimension > 0) {
        requestedDimension = logicalDimension;
    }
    return std::clamp(requestedDimension, 1, MAX_GRID_DIMENSION);
}

// ---------------------------------------------------------------------------
// LedFrame
// ---------------------------------------------------------------------------

LedFrame::LedFrame(const LedLayout& layout) : frameBytes(layout.getFrameBytes(), 0) {}

void LedFrame::clear() {
    std::fill(frameBytes.begin(), frameBytes.end(), 0);
}

// ---------------------------------------------------------------------------
// GridCanvas
// ---------------------------------------------------------------------------

GridCanvas::GridCanvas(int canvasWidth, int canvasHeight)
    : gridWidth(canvasWidth),
      gridHeight(canvasHeight),
      gridCells(static_cast<size_t>(canvasWidth) * static_cast<size_t>(canvasHeight), RgbColor{0, 0, 0}) {}

void GridCanvas::fill(RgbColor color) {
    std::fill(gridCells.begin(), gridCells.end(), color);
}

const RgbColor& GridCanvas::pixel(int column, int row) const {
    const size_t rowStart = static_cast<size_t>(row) * static_cast<size_t>(gridWidth);
    return gridCells[rowStart + static_cast<size_t>(column)];
}

bool GridCanvas::isInsideGrid(int column, int row) const {
    return column >= 0 && column < gridWidth && row >= 0 && row < gridHeight;
}

void GridCanvas::setPixel(int column, int row, RgbColor color) {
    if (isInsideGrid(column, row) == false) {
        return;
    }
    const size_t rowStart = static_cast<size_t>(row) * static_cast<size_t>(gridWidth);
    gridCells[rowStart + static_cast<size_t>(column)] = color;
}

namespace {

// A channel plus a weighted amount, rounded and held to a byte:
// addSaturating(250, 10.0f) -> 255
uint8_t addSaturating(uint8_t existingValue, float incomingValue) {
    const float summed = static_cast<float>(existingValue) + incomingValue;
    return static_cast<uint8_t>(std::clamp(summed + 0.5f, 0.0f, 255.0f));
}

}  // namespace

void GridCanvas::addPixel(int column, int row, RgbColor tint, float weight) {
    if (isInsideGrid(column, row) == false || weight <= 0.0f) {
        return;
    }
    const size_t rowStart = static_cast<size_t>(row) * static_cast<size_t>(gridWidth);
    RgbColor& destination = gridCells[rowStart + static_cast<size_t>(column)];
    destination.red = addSaturating(destination.red, tint.red * weight);
    destination.green = addSaturating(destination.green, tint.green * weight);
    destination.blue = addSaturating(destination.blue, tint.blue * weight);
}

void GridCanvas::drawLine(int startColumn, int startRow, int endColumn, int endRow, RgbColor color) {
    const int columnDistance = std::abs(endColumn - startColumn);
    const int rowDistance = -std::abs(endRow - startRow);
    const int columnStep = (startColumn < endColumn) ? 1 : -1;
    const int rowStep = (startRow < endRow) ? 1 : -1;
    int stepError = columnDistance + rowDistance;
    int column = startColumn;
    int row = startRow;

    while (true) {
        setPixel(column, row, color);
        if (column == endColumn && row == endRow) {
            break;
        }
        const int doubledError = 2 * stepError;
        if (doubledError >= rowDistance) {
            stepError = stepError + rowDistance;
            column = column + columnStep;
        }
        if (doubledError <= columnDistance) {
            stepError = stepError + columnDistance;
            row = row + rowStep;
        }
    }
}

void GridCanvas::drawVerticalBar(int column, int barHeight, RgbColor color) {
    const int boundedHeight = std::clamp(barHeight, 0, gridHeight);
    const int topRow = gridHeight - boundedHeight;
    for (int row = gridHeight - 1; row >= topRow; --row) {
        setPixel(column, row, color);
    }
}

// ---------------------------------------------------------------------------
// LedGridMap
// ---------------------------------------------------------------------------

LedGridMap LedGridMap::proportional(const LedLayout& layout, int gridWidth, int gridHeight) {
    LedGridMap ledMap;
    for (const LedPixel& pixel : layout.getPixels()) {
        const int column = std::clamp(static_cast<int>(pixel.normX * gridWidth), 0, gridWidth - 1);
        const int row = std::clamp(static_cast<int>(pixel.normY * gridHeight), 0, gridHeight - 1);
        ledMap.addLed(pixel.frameByteOffset(), (row * gridWidth) + column);
    }
    return ledMap;
}

LedGridMap LedGridMap::croppedToAspect(const LedLayout& layout, int gridWidth, int gridHeight) {
    const float targetAspect = layout.getTargetAspect();
    const float gridAspect = static_cast<float>(gridWidth) / static_cast<float>(gridHeight);
    int croppedWidth = gridWidth;
    int croppedHeight = gridHeight;
    int cropOffsetX = 0;
    int cropOffsetY = 0;
    if (gridAspect > targetAspect) {
        croppedWidth = static_cast<int>(gridHeight * targetAspect);
        cropOffsetX = (gridWidth - croppedWidth) / 2;
    } else {
        croppedHeight = static_cast<int>(gridWidth / targetAspect);
        cropOffsetY = (gridHeight - croppedHeight) / 2;
    }

    LedGridMap ledMap;
    for (const LedPixel& pixel : layout.getPixels()) {
        const int columnInCrop = static_cast<int>(pixel.normX * (croppedWidth - 1));
        const int rowInCrop = static_cast<int>(pixel.normY * (croppedHeight - 1));
        const int column = std::clamp(cropOffsetX + columnInCrop, 0, gridWidth - 1);
        const int row = std::clamp(cropOffsetY + rowInCrop, 0, gridHeight - 1);
        ledMap.addLed(pixel.frameByteOffset(), (row * gridWidth) + column);
    }
    return ledMap;
}

void LedGridMap::addLed(size_t frameByteOffset, int cellIndex) {
    ledCells.push_back({frameByteOffset, cellIndex});
}

void LedGridMap::copyToFrame(const std::vector<RgbColor>& cells, LedFrame& frame) const {
    for (const LedCell& ledCell : ledCells) {
        frame.setLedAt(ledCell.frameByteOffset, cells[static_cast<size_t>(ledCell.cellIndex)]);
    }
}
