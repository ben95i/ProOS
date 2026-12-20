// ws281xdither.h — the WS2812 output's tone curve and spatiotemporal dither
//
// A WS2812 shows 8 bits a channel, so the output keeps more: each 8-bit input
// goes through a tone curve and the brightness into Q8.8 fixed point
// (buildScaleTable), and the dither turns that back into 8 bits, so dim levels
// average out right over time and space. A Fadecandy does this in its firmware.
//
//   uint32_t scaleTable[256];
//   buildScaleTable(masterScale, ToneCurve(), scaleTable);   // when the brightness moves
//   Ditherer ditherer;
//   ditherer.configure(16, 16, 4.0f);
//   bool isSteady = ditherer.render(frame, scaleTable, ditheredFrame);  // every refresh

#pragma once

#include <cstddef>
#include <cstdint>
#include <vector>

// Q8.8 fixed point is used throughout the dither pipeline.
constexpr int DITHER_FRACTION_BITS = 8;
constexpr int32_t DITHER_ONE = 1 << DITHER_FRACTION_BITS;
constexpr int32_t OUTPUT_CEILING = 255 * DITHER_ONE;

// Optional shadow compression. With gammaFloor equal to gammaFull (the default)
// the curve is a plain fixed gamma and nothing adapts. Setting gammaFloor below
// gammaFull fades the exponent down as the available headroom shrinks, which
// keeps dark content above the quantiser floor when there are only a handful of
// output levels left — at the cost of contrast and some desaturation, since
// lifting a dark channel more than a bright one pulls colours toward grey.
struct ToneCurve {
    float gammaFull = 2.8f;       // range 1.0-3.2, display gamma
    float gammaFloor = 2.8f;      // range 0.7-3.2, gamma once headroom runs out
    float headroomFull = 24.0f;   // range 8-64 LSB, where gammaFull applies in full
    float headroomFloor = 2.0f;   // range 1-8 LSB, where gammaFloor is reached
};

// Builds input byte -> Q8.8 output value for a master scale (0-1, the brightness
// and the power limit). Call only when the scale changes.
void buildScaleTable(float masterScale, const ToneCurve& tone, uint32_t table[256]);

// R2 low-discrepancy threshold, shared across R/G/B on purpose: per-channel
// offsets guarantee the channels never round up together, which turns every
// sub-LSB neutral pixel into a pure red, green or blue dot.
// computeOrderedThreshold(0, 0) -> 0
uint8_t computeOrderedThreshold(int panelX, int panelY);

// Each channel of each pixel is either a first-order temporal modulator (exact
// time average, no grain) or a spatial error-diffusion pixel (static, preserves
// structure at very low levels). The mix is chosen per pixel by output level.
// Set height to 1 for a strip or ring; diffusion then runs one-dimensionally.
class Ditherer {
public:
    // Sizes the dither for a width x height picture. Below `crossoverLevel`
    // output LSBs the work shifts from temporal to spatial dithering.
    void configure(int width, int height, float crossoverLevel = 10.0f);

    // Supplies a threshold per pixel keyed to physical geometry rather than to
    // the incoming image's coordinates; one of the wrong size is ignored.
    void setMask(const std::vector<uint8_t>& perPixelMask);

    // `source` and `destination` are interleaved RGB, width x height x 3 bytes.
    // Returns true when the dither has reached a fixed point, i.e. the next
    // frame would produce byte-identical output.
    bool render(const uint8_t* source, const uint32_t scaleTable[256], uint8_t* destination);

private:
    // Fills the temporal gain table for `crossoverLevel`.
    void rebuildTables(float crossoverLevel);

    int ditherWidth = 0;
    int ditherHeight = 0;
    std::vector<uint8_t> maskTable;
    std::vector<uint8_t> selectTable;
    std::vector<int32_t> carryTable;
    std::vector<int32_t> spatialErrorTable;
    int32_t temporalGainTable[256] = {0};
};
