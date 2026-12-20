// ledframe.h — what an effect draws into: a frame for the LEDs, and a grid
// canvas with a map from its cells to the LEDs
//
// Effects that draw each LED from its position write straight into a LedFrame.
// Effects that draw on a grid (oscope, spectro, maze) draw on a GridCanvas or a
// grid of colours, and a LedGridMap, worked out once when the effect is made,
// copies each LED's cell into the frame.
//
//   LedFrame frame(layout);
//   frame.setLed(pixel, {255, 0, 0});
//   context.showFrame(frame.bytes());
//
//   GridCanvas canvas(16, 16);
//   LedGridMap ledMap = LedGridMap::proportional(layout, 16, 16);
//   canvas.drawLine(0, 0, 15, 15, color);
//   ledMap.copyToFrame(canvas.cells(), frame);

#pragma once

#include <cstddef>
#include <cstdint>
#include <vector>

#include "colormath.h"
#include "ledlayout.h"

// The largest grid a grid-drawn effect makes for a layout.
constexpr int MAX_GRID_DIMENSION = 1024;

// A layout's logical size as a grid size, `fallbackDimension` for a layout with
// none, kept to 1-MAX_GRID_DIMENSION: gridDimensionFor(16, 64) -> 16, (0, 64) -> 64
int gridDimensionFor(int logicalDimension, int fallbackDimension);

// One frame of RGB bytes for a layout, every LED black to begin with.
class LedFrame {
public:
    explicit LedFrame(const LedLayout& layout);

    // Turns every LED black.
    void clear();

    // Sets one LED's colour.
    void setLed(const LedPixel& pixel, RgbColor color) { setLedAt(pixel.frameByteOffset(), color); }

    // Sets the LED whose bytes start at `byteOffset` (LedPixel::frameByteOffset()).
    void setLedAt(size_t byteOffset, RgbColor color) {
        frameBytes[byteOffset] = color.red;
        frameBytes[byteOffset + 1] = color.green;
        frameBytes[byteOffset + 2] = color.blue;
    }

    // The frame, for EffectContext::showFrame().
    const std::vector<uint8_t>& bytes() const { return frameBytes; }

    // The frame's bytes, for an effect writing them itself.
    uint8_t* data() { return frameBytes.data(); }

private:
    std::vector<uint8_t> frameBytes;
};

// A width x height grid of colours, row after row, black to begin with.
class GridCanvas {
public:
    GridCanvas(int canvasWidth, int canvasHeight);

    int width() const { return gridWidth; }
    int height() const { return gridHeight; }

    // Every cell, row after row.
    const std::vector<RgbColor>& cells() const { return gridCells; }

    // Sets every cell to `color`.
    void fill(RgbColor color);

    // The cell at a column and row, both inside the grid.
    const RgbColor& pixel(int column, int row) const;

    // Sets one cell; a cell outside the grid is ignored.
    void setPixel(int column, int row, RgbColor color);

    // Adds `tint` times `weight` to one cell, each channel rounded and held at
    // 255; a cell outside the grid, or a weight of 0 or less, is ignored.
    void addPixel(int column, int row, RgbColor tint, float weight);

    // Draws a one-cell line between two cells, both ends included (Bresenham).
    void drawLine(int startColumn, int startRow, int endColumn, int endRow, RgbColor color);

    // Fills `barHeight` cells of a column up from the bottom row.
    void drawVerticalBar(int column, int barHeight, RgbColor color);

private:
    // True when the column and row are inside the grid.
    bool isInsideGrid(int column, int row) const;

    int gridWidth;
    int gridHeight;
    std::vector<RgbColor> gridCells;
};

// Which grid cell each LED shows, worked out once, so a frame is one copy per LED.
class LedGridMap {
public:
    // Each LED at its position across the grid, scaled to the grid's width and
    // height: column = normX x width, row = normY x height (spectro).
    static LedGridMap proportional(const LedLayout& layout, int gridWidth, int gridHeight);

    // The grid cropped to the layout's aspect, centred, each LED at its position
    // across the crop from its first cell to its last (oscope).
    static LedGridMap croppedToAspect(const LedLayout& layout, int gridWidth, int gridHeight);

    // Adds an LED whose bytes start at `frameByteOffset` showing cell `cellIndex`.
    void addLed(size_t frameByteOffset, int cellIndex);

    // Writes each LED's cell from `cells` into `frame`.
    void copyToFrame(const std::vector<RgbColor>& cells, LedFrame& frame) const;

private:
    struct LedCell {
        size_t frameByteOffset;
        int cellIndex;
    };
    std::vector<LedCell> ledCells;
};
