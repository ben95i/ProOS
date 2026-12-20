// ws281xdither.cpp — the WS2812 output's tone curve and dither (see ws281xdither.h)

#include "ws281xdither.h"

#include <algorithm>
#include <cmath>
#include <cstring>

namespace {

constexpr double R2_ALPHA_X = 0.7548776662466927;
constexpr double R2_ALPHA_Y = 0.5698402909980532;

// Selector deciding which pixels run temporally. Must be independent of the
// ordered threshold or the temporal subset is biased and the average drifts.
// computeModeSelector(slot) -> 0-255, a hash of the slot
uint8_t computeModeSelector(int slotIndex) {
    uint32_t state = static_cast<uint32_t>(slotIndex) * 2654435761u;
    state ^= state >> 15;
    state *= 0x27D4EB2Du;
    state ^= state >> 15;
    return static_cast<uint8_t>(state & 0xFFu);
}

// Clamps a level into one byte's range: clampToByteLevel(300) -> 255
int32_t clampToByteLevel(int32_t level) {
    if (level < 0) {
        return 0;
    }
    if (level > 255) {
        return 255;
    }
    return level;
}

}  // namespace

void buildScaleTable(float masterScale, const ToneCurve& tone, uint32_t table[256]) {
    const float headroom = masterScale * 255.0f;
    const float span = std::max(1e-6f, tone.headroomFull - tone.headroomFloor);
    const float blend = std::clamp((headroom - tone.headroomFloor) / span, 0.0f, 1.0f);
    const float effectiveGamma = tone.gammaFloor + ((tone.gammaFull - tone.gammaFloor) * blend);

    for (int inputLevel = 0; inputLevel < 256; ++inputLevel) {
        const float normalizedLevel = static_cast<float>(inputLevel) / 255.0f;
        const float outputValue = std::pow(normalizedLevel, effectiveGamma) * masterScale * 255.0f;
        const int32_t fixedPoint = static_cast<int32_t>(std::lround(outputValue * static_cast<float>(DITHER_ONE)));
        table[inputLevel] = static_cast<uint32_t>(std::clamp<int32_t>(fixedPoint, 0, OUTPUT_CEILING));
    }
}

uint8_t computeOrderedThreshold(int panelX, int panelY) {
    const double raw = (panelX * R2_ALPHA_X) + (panelY * R2_ALPHA_Y);
    const double fractional = raw - std::floor(raw);
    return static_cast<uint8_t>(std::min(255, static_cast<int>(fractional * 256.0)));
}

void Ditherer::rebuildTables(float crossoverLevel) {
    const float crossover = std::max(0.5f, crossoverLevel);
    for (int outputLevel = 0; outputLevel < 256; ++outputLevel) {
        float fraction = std::clamp(static_cast<float>(outputLevel) / crossover, 0.0f, 1.0f);
        fraction = fraction * fraction * (3.0f - (2.0f * fraction));  // smoothstep
        temporalGainTable[outputLevel] = static_cast<int32_t>(std::lround(fraction * static_cast<float>(DITHER_ONE)));
    }
}

void Ditherer::configure(int width, int height, float crossoverLevel) {
    ditherWidth = std::max(1, width);
    ditherHeight = std::max(1, height);
    const size_t pixelCount = static_cast<size_t>(ditherWidth) * static_cast<size_t>(ditherHeight);
    const size_t slotCount = pixelCount * 3;

    maskTable.resize(pixelCount);
    selectTable.resize(slotCount);
    carryTable.assign(slotCount, 0);
    spatialErrorTable.assign(slotCount, 0);

    for (int rowIndex = 0; rowIndex < ditherHeight; ++rowIndex) {
        for (int columnIndex = 0; columnIndex < ditherWidth; ++columnIndex) {
            const int pixelIndex = (rowIndex * ditherWidth) + columnIndex;
            maskTable[pixelIndex] = computeOrderedThreshold(columnIndex, rowIndex);
            for (int channelIndex = 0; channelIndex < 3; ++channelIndex) {
                const int slot = (pixelIndex * 3) + channelIndex;
                selectTable[slot] = computeModeSelector(slot);
            }
        }
    }

    rebuildTables(crossoverLevel);
}

void Ditherer::setMask(const std::vector<uint8_t>& perPixelMask) {
    if (perPixelMask.size() == maskTable.size()) {
        maskTable = perPixelMask;
    }
}

bool Ditherer::render(const uint8_t* source, const uint32_t scaleTable[256], uint8_t* destination) {
    const uint8_t* const masks = maskTable.data();
    const uint8_t* const selectors = selectTable.data();
    int32_t* const carries = carryTable.data();
    int32_t* const spatialError = spatialErrorTable.data();
    const int32_t* const gainTable = temporalGainTable;
    const bool isOneDimensional = (ditherHeight == 1);

    std::memset(spatialError, 0, spatialErrorTable.size() * sizeof(int32_t));
    int32_t changeAccumulator = 0;

    for (int rowIndex = 0; rowIndex < ditherHeight; ++rowIndex) {
        const bool isRowReversed = (rowIndex & 1) != 0;
        const int scanDirection = isRowReversed ? -1 : 1;

        for (int stepIndex = 0; stepIndex < ditherWidth; ++stepIndex) {
            const int columnIndex = isRowReversed ? (ditherWidth - 1 - stepIndex) : stepIndex;
            const int pixelIndex = (rowIndex * ditherWidth) + columnIndex;
            const int byteOffset = pixelIndex * 3;
            const int32_t orderedThreshold = masks[pixelIndex];

            for (int channelIndex = 0; channelIndex < 3; ++channelIndex) {
                const int slot = byteOffset + channelIndex;

                const int32_t target = static_cast<int32_t>(scaleTable[source[slot]]) + carries[slot] +
                                       spatialError[slot];

                // Mode index is taken pre-quantiser so a pixel cannot oscillate
                // between the two dithering strategies frame to frame.
                const int32_t outputLevel = clampToByteLevel(target >> DITHER_FRACTION_BITS);
                const bool runsTemporally = selectors[slot] < gainTable[outputLevel];

                // Temporal pixels take the shared ordered threshold, which
                // decorrelates their phase without splitting the channels.
                // Spatial pixels round to nearest and let the diffusion carry
                // the residual, which is what preserves image structure.
                const int32_t quantiserOffset = runsTemporally ? orderedThreshold : (DITHER_ONE / 2);
                const int32_t quantized = clampToByteLevel((target + quantiserOffset) >> DITHER_FRACTION_BITS);

                // The residual goes to exactly one destination — forward in time
                // or outward in space — never both, or it would show up twice.
                const int32_t residual = target - (quantized << DITHER_FRACTION_BITS);
                const int32_t newCarry = runsTemporally ? residual : 0;
                changeAccumulator |= newCarry ^ carries[slot];
                carries[slot] = newCarry;

                const bool diffusesResidual = (runsTemporally == false) && (residual != 0);
                if (diffusesResidual == true) {
                    const int nextColumn = columnIndex + scanDirection;
                    const bool isNextInRange = (nextColumn >= 0) && (nextColumn < ditherWidth);

                    if (isOneDimensional == true) {
                        // A strip or ring has no row below, so the whole residual
                        // goes to the next pixel; splitting it would discard
                        // 9/16 of the error and darken the output.
                        if (isNextInRange == true) {
                            spatialError[(nextColumn * 3) + channelIndex] += residual;
                        }
                    } else {
                        const int backColumn = columnIndex - scanDirection;
                        const int nextRow = rowIndex + 1;
                        const bool hasNextRow = nextRow < ditherHeight;

                        if (isNextInRange == true) {
                            spatialError[(((rowIndex * ditherWidth) + nextColumn) * 3) + channelIndex] +=
                                (residual * 7) / 16;
                        }
                        if (hasNextRow == true) {
                            const int belowBase = (nextRow * ditherWidth) * 3;
                            if (backColumn >= 0 && backColumn < ditherWidth) {
                                spatialError[belowBase + (backColumn * 3) + channelIndex] += (residual * 3) / 16;
                            }
                            spatialError[belowBase + (columnIndex * 3) + channelIndex] += (residual * 5) / 16;
                            if (isNextInRange == true) {
                                spatialError[belowBase + (nextColumn * 3) + channelIndex] += residual / 16;
                            }
                        }
                    }
                }

                destination[slot] = static_cast<uint8_t>(quantized);
            }
        }
    }

    return changeAccumulator == 0;
}
