// spectro.cpp — microphone spectrum analyser over a scrolling starfield
//
// The starfield is generated in-program: no image asset. The bars, their decay
// and the auto gain run on real time, so they keep up with the music at any
// speed; the website's speed slows the stars' scroll and the colour cycle.
//
// SPECTRO_DEBUG=1 in pixelserver's environment prints a signal-chain readout
// once a second, so a silent display can be traced to a stage rather than
// guessed at.

#include "audiocapture.h"
#include "colormath.h"
#include "effect.h"
#include "effectclock.h"
#include "ledframe.h"

#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstdint>
#include <cstdlib>
#include <iostream>
#include <random>
#include <stdexcept>
#include <string>
#include <vector>

namespace {

// --- OUTPUT ---
constexpr int MAX_COLOR_VALUE = 255;

// --- AUDIO ---
constexpr int AUDIO_BLOCK_SIZE = 1024;             // must be a power of two: this is the FFT length
constexpr unsigned int ALSA_LATENCY_MICROSECONDS = 100000;  // ~4 blocks of slack in the ring buffer
constexpr float PCM_NORMALIZATION_FACTOR = 32768.0f;
constexpr double HAMMING_WINDOW_ALPHA = 0.54;
constexpr double HAMMING_WINDOW_BETA = 0.46;
constexpr double TWO_PI_CONSTANT = 6.283185307179586476925286766559;

// --- BAR DYNAMICS ---
// Expressed per second, not per frame, so the fall speed no longer depends on
// how fast the render loop happens to be running.
constexpr float PEAK_FRACTION_RETAINED_PER_SECOND = 0.0068f;
constexpr float AGC_FRACTION_RETAINED_PER_SECOND = 0.0068f;
constexpr float HUE_UNITS_PER_SECOND = 50.0f;

// --- RESPONSE CURVE ---
// Music energy falls off with frequency, so on a linear magnitude scale the low
// bars dominate and the high ones only twitch on transients. A decibel window
// fixes that: bar height becomes loudness rather than raw amplitude.
constexpr float DEFAULT_DYNAMIC_RANGE_DB = 45.0f;  // 0 restores the old linear response
// Pink-noise compensation, a gentle lift with frequency (3 dB/octave is flat for
// pink noise). 0 disables it.
constexpr float SPECTRUM_TILT_DB_PER_OCTAVE = 3.0f;
constexpr float DECIBELS_PER_OCTAVE = 6.0205999f;

// --- AS THE WEBSITE RUNS IT ---
// Twice the height, 8 bars over 800-3500 Hz, a 0.03 gain floor, the stars
// scrolling a row a second, and a 30 dB window.
constexpr float VERTICAL_ZOOM = 2.0f;
constexpr int REQUESTED_BAND_COUNT = 8;
constexpr float MINIMUM_FREQUENCY_HZ = 800.0f;
constexpr float MAXIMUM_FREQUENCY_HZ = 3500.0f;
constexpr float MINIMUM_AGC_THRESHOLD = 0.03f;
constexpr float SCROLL_ROWS_PER_SECOND = 1.0f;
constexpr float DYNAMIC_RANGE_DECIBELS = 30.0f;

// Layouts with no logical size (none today) get this internal grid.
constexpr int FALLBACK_GRID_DIMENSION = 16;

// --- STARFIELD ---
constexpr float STAR_DENSITY_PER_CELL = 0.17f;
constexpr int STAR_COUNT_MINIMUM = 12;
constexpr int STAR_COUNT_MAXIMUM = 8192;
constexpr float DEFAULT_SCROLL_ROWS_PER_SECOND = 1.6f;
constexpr uint32_t STARFIELD_RANDOM_SEED = 0x5EED1234u;
constexpr float STAR_BRIGHTNESS_MINIMUM = 0.30f;  // faint distant stars
constexpr float STAR_BRIGHTNESS_MAXIMUM = 1.00f;  // near, bright stars
constexpr float STAR_TWINKLE_RATE_MINIMUM = 0.5f;  // radians per second
constexpr float STAR_TWINKLE_RATE_MAXIMUM = 3.2f;
constexpr float STAR_TWINKLE_DEPTH_MINIMUM = 0.15f;  // steady stars
constexpr float STAR_TWINKLE_DEPTH_MAXIMUM = 0.85f;  // hard sparklers
constexpr float STAR_BLUE_TINT_PROBABILITY = 0.35f;

// Very dark blue: on WS2812s anything above about 20 stops reading as "night".
constexpr RgbColor NIGHT_SKY_COLOR = {0, 2, 14};
constexpr RgbColor STAR_COLOR_WHITE = {255, 255, 255};
constexpr RgbColor STAR_COLOR_BLUE_WHITE = {200, 220, 255};

// ---------------------------------------------------------------------------
// Procedural starfield
// ---------------------------------------------------------------------------
// Replaces the scrolled JPEG. Point-sampling a 1920x391 photo down to a 16-wide
// grid read one source pixel in every 120 across and one in every 24 down, so
// most stars were never sampled at all and the rest flashed in and out as the
// offset moved. Generated stars live in grid space instead, so every one of them
// lands on the panel, wraps seamlessly, and scrolls with sub-row interpolation.
class StarField {
public:
    // Scatters the stars over a grid, the same sky every run.
    void generateStars(int gridWidth, int gridHeight) {
        fieldHeightRows = static_cast<float>(gridHeight);

        const int requestedCount =
            static_cast<int>(static_cast<float>(gridWidth) * gridHeight * STAR_DENSITY_PER_CELL);
        const int starCount = std::clamp(requestedCount, STAR_COUNT_MINIMUM, STAR_COUNT_MAXIMUM);

        // Fixed seed: the same sky every run, which makes visual changes
        // reproducible instead of a different field on each restart.
        std::mt19937 randomEngine(STARFIELD_RANDOM_SEED);
        std::uniform_real_distribution<float> unitRange(0.0f, 1.0f);
        std::uniform_int_distribution<int> columnRange(0, std::max(0, gridWidth - 1));

        stars.clear();
        stars.reserve(starCount);
        for (int starIndex = 0; starIndex < starCount; ++starIndex) {
            Star newStar;
            newStar.gridColumn = columnRange(randomEngine);
            newStar.rowPosition = unitRange(randomEngine) * fieldHeightRows;
            newStar.baseBrightness = STAR_BRIGHTNESS_MINIMUM +
                unitRange(randomEngine) * (STAR_BRIGHTNESS_MAXIMUM - STAR_BRIGHTNESS_MINIMUM);
            newStar.twinklePhase = unitRange(randomEngine) * static_cast<float>(TWO_PI_CONSTANT);
            newStar.twinkleRate = STAR_TWINKLE_RATE_MINIMUM +
                unitRange(randomEngine) * (STAR_TWINKLE_RATE_MAXIMUM - STAR_TWINKLE_RATE_MINIMUM);
            newStar.twinkleDepth = STAR_TWINKLE_DEPTH_MINIMUM +
                unitRange(randomEngine) * (STAR_TWINKLE_DEPTH_MAXIMUM - STAR_TWINKLE_DEPTH_MINIMUM);
            newStar.tintColor = (unitRange(randomEngine) < STAR_BLUE_TINT_PROBABILITY)
                                    ? STAR_COLOR_BLUE_WHITE
                                    : STAR_COLOR_WHITE;
            stars.push_back(newStar);
        }
    }

    // Time arrives as a double and is wrapped before it is narrowed: a float count
    // of seconds loses its fine steps after about a day of running, which turned
    // the smooth scroll and twinkle into visible jumps.
    void renderInto(GridCanvas& canvas, double elapsedSeconds, float scrollRowsPerSecond) const {
        canvas.fill(NIGHT_SKY_COLOR);
        if (stars.empty() == true || fieldHeightRows <= 0.0f) {
            return;
        }

        const int gridHeight = canvas.height();
        const float scrollOffsetRows = static_cast<float>(
            std::fmod(elapsedSeconds * static_cast<double>(scrollRowsPerSecond), static_cast<double>(fieldHeightRows)));

        for (const Star& currentStar : stars) {
            // Wrap into [0, height). Stars are stored in grid space, so the seam
            // is exact - the photo's top and bottom edges never matched, which
            // put a visible tear through the panel once per loop.
            float wrappedRow = std::fmod(currentStar.rowPosition + scrollOffsetRows, fieldHeightRows);
            if (wrappedRow < 0.0f) {
                wrappedRow += fieldHeightRows;
            }

            const float twinkleWave = static_cast<float>(
                std::sin(elapsedSeconds * static_cast<double>(currentStar.twinkleRate) + currentStar.twinklePhase));
            const float twinkleScale = 1.0f - currentStar.twinkleDepth * (0.5f - 0.5f * twinkleWave);
            const float starBrightness = currentStar.baseBrightness * twinkleScale;
            if (starBrightness <= 0.0f) {
                continue;
            }

            // Split each star across the two rows it straddles so the scroll is a
            // smooth drift rather than a jump from one row to the next.
            const float flooredRow = std::floor(wrappedRow);
            const int upperRow = static_cast<int>(flooredRow);
            const float lowerWeight = wrappedRow - flooredRow;
            const int lowerRow = (upperRow + 1) % gridHeight;

            canvas.addPixel(currentStar.gridColumn, upperRow, currentStar.tintColor, starBrightness * (1.0f - lowerWeight));
            canvas.addPixel(currentStar.gridColumn, lowerRow, currentStar.tintColor, starBrightness * lowerWeight);
        }
    }

private:
    struct Star {
        int gridColumn;
        float rowPosition;
        float baseBrightness;
        float twinklePhase;
        float twinkleRate;
        float twinkleDepth;
        RgbColor tintColor;
    };

    std::vector<Star> stars;
    float fieldHeightRows = 0.0f;
};

// ---------------------------------------------------------------------------
// Spectrum analysis
// ---------------------------------------------------------------------------
class SpectrumAnalyzer {
public:
    SpectrumAnalyzer(int transformSize, int bandCount, float minimumFrequency, float maximumFrequency,
                     unsigned int sampleRate)
        : fftSize(transformSize) {
        buildWindowTable();
        buildTwiddleTables();
        buildBitReversalTable();
        buildBandBinRanges(bandCount, minimumFrequency, maximumFrequency, sampleRate);
        realComponents.assign(fftSize, 0.0f);
        imaginaryComponents.assign(fftSize, 0.0f);
        binMagnitudes.assign(fftSize / 2 + 1, 0.0f);
    }

    // The bands the frequency range holds bins for: at most the count asked for.
    int getUsableBandCount() const { return static_cast<int>(bandBinRanges.size()); }

    // Writes one averaged magnitude per band of `audioSamples` into
    // `bandAmplitudesOut`, all 0 for a block shorter than the transform.
    void analyzeBlock(const std::vector<int16_t>& audioSamples, std::vector<float>& bandAmplitudesOut) {
        bandAmplitudesOut.assign(bandBinRanges.size(), 0.0f);
        if (static_cast<int>(audioSamples.size()) < fftSize) {
            return;
        }

        // Remove DC before windowing. Without this, any bias on the capture
        // device lands in bin 0, which the lowest band was reading directly -
        // that pinned the first bar high and, through the AGC, held every other
        // bar down.
        double runningTotal = 0.0;
        for (int sampleIndex = 0; sampleIndex < fftSize; ++sampleIndex) {
            runningTotal += audioSamples[sampleIndex];
        }
        const float meanSampleValue = static_cast<float>(runningTotal / fftSize);

        for (int sampleIndex = 0; sampleIndex < fftSize; ++sampleIndex) {
            const float centredSample =
                (static_cast<float>(audioSamples[sampleIndex]) - meanSampleValue) / PCM_NORMALIZATION_FACTOR;
            realComponents[sampleIndex] = centredSample * windowTable[sampleIndex];
            imaginaryComponents[sampleIndex] = 0.0f;
        }

        runTransform();

        const int usableBinCount = fftSize / 2 + 1;
        for (int binIndex = 0; binIndex < usableBinCount; ++binIndex) {
            binMagnitudes[binIndex] = std::sqrt(realComponents[binIndex] * realComponents[binIndex] +
                                                imaginaryComponents[binIndex] * imaginaryComponents[binIndex]);
        }

        for (size_t bandIndex = 0; bandIndex < bandBinRanges.size(); ++bandIndex) {
            const BinRange& currentRange = bandBinRanges[bandIndex];
            float accumulatedMagnitude = 0.0f;
            for (int binIndex = currentRange.firstBin; binIndex < currentRange.lastBin; ++binIndex) {
                accumulatedMagnitude += binMagnitudes[binIndex];
            }
            bandAmplitudesOut[bandIndex] =
                accumulatedMagnitude / static_cast<float>(currentRange.lastBin - currentRange.firstBin) *
                bandTiltWeights[bandIndex];
        }
    }

private:
    struct BinRange {
        int firstBin, lastBin;  // half-open
    };

    // The Hamming window, once.
    void buildWindowTable() {
        // Was recomputed with a cos() call per sample per frame: 60k transcendental
        // calls a second on a Pi for a table that never changes.
        windowTable.resize(fftSize);
        for (int sampleIndex = 0; sampleIndex < fftSize; ++sampleIndex) {
            windowTable[sampleIndex] = static_cast<float>(
                HAMMING_WINDOW_ALPHA -
                HAMMING_WINDOW_BETA * std::cos(TWO_PI_CONSTANT * sampleIndex / (fftSize - 1)));
        }
    }

    // The transform's rotation factors, once.
    void buildTwiddleTables() {
        twiddleCosine.resize(fftSize / 2);
        twiddleSine.resize(fftSize / 2);
        for (int twiddleIndex = 0; twiddleIndex < fftSize / 2; ++twiddleIndex) {
            const double rotationAngle = -TWO_PI_CONSTANT * twiddleIndex / fftSize;
            twiddleCosine[twiddleIndex] = static_cast<float>(std::cos(rotationAngle));
            twiddleSine[twiddleIndex] = static_cast<float>(std::sin(rotationAngle));
        }
    }

    // Each index's bit-reversed partner, for the transform's first pass.
    void buildBitReversalTable() {
        bitReversalTable.resize(fftSize);
        int reversedIndex = 0;
        for (int currentIndex = 1; currentIndex < fftSize; ++currentIndex) {
            int halfSizeBitMask = fftSize >> 1;
            while ((reversedIndex & halfSizeBitMask) != 0) {
                reversedIndex ^= halfSizeBitMask;
                halfSizeBitMask >>= 1;
            }
            reversedIndex ^= halfSizeBitMask;
            bitReversalTable[currentIndex] = reversedIndex;
        }
    }

    // Log-spaced bands, but forced to be strictly increasing and non-overlapping.
    // At 1024 samples and 44.1 kHz a bin is 43 Hz wide, so several of the lowest
    // log bands mapped onto the same bin and those bars moved as one block.
    void buildBandBinRanges(int bandCount, float minimumFrequency, float maximumFrequency,
                            unsigned int sampleRate) {
        const int highestBin = fftSize / 2;
        const float logMinimum = std::log10(minimumFrequency);
        const float logMaximum = std::log10(maximumFrequency);
        const float logStep = (logMaximum - logMinimum) / static_cast<float>(bandCount);

        bandBinRanges.clear();
        bandBinRanges.reserve(bandCount);

        // Seed from the requested minimum frequency, not from bin 1. Seeding at 1
        // handed the first band every bin from DC upward, so it swallowed all the
        // bass regardless of the configured low cutoff. Bin 0 is DC and is never
        // part of a band.
        int previousEndBin = std::max(1, static_cast<int>(minimumFrequency * fftSize / sampleRate));
        for (int bandIndex = 0; bandIndex < bandCount; ++bandIndex) {
            const float endFrequency = std::pow(10.0f, logMinimum + (bandIndex + 1) * logStep);
            int endBin = static_cast<int>(endFrequency * fftSize / sampleRate);

            const int startBin = previousEndBin;
            endBin = std::clamp(endBin, startBin + 1, highestBin);

            // Out of bins: the remaining bands would be empty, so stop here
            // rather than emitting bars that can never move.
            if (startBin >= highestBin) {
                break;
            }

            bandBinRanges.push_back({startBin, endBin});
            previousEndBin = endBin;
        }

        // Precomputed per-band tilt, referenced to the lowest band so the low end
        // keeps its existing scale and the higher bands are lifted.
        bandTiltWeights.assign(bandBinRanges.size(), 1.0f);
        if (SPECTRUM_TILT_DB_PER_OCTAVE != 0.0f && !bandBinRanges.empty()) {
            const float tiltExponent = SPECTRUM_TILT_DB_PER_OCTAVE / DECIBELS_PER_OCTAVE;
            const float binToHertz = static_cast<float>(sampleRate) / fftSize;
            const auto geometricCentre = [&](const BinRange& range) {
                return std::sqrt(static_cast<float>(range.firstBin) * range.lastBin) * binToHertz;
            };
            const float referenceCentre = geometricCentre(bandBinRanges.front());
            for (size_t bandIndex = 0; bandIndex < bandBinRanges.size(); ++bandIndex) {
                bandTiltWeights[bandIndex] =
                    std::pow(geometricCentre(bandBinRanges[bandIndex]) / referenceCentre, tiltExponent);
            }
        }
    }

    // An in-place radix-2 FFT of realComponents and imaginaryComponents.
    void runTransform() {
        for (int currentIndex = 1; currentIndex < fftSize; ++currentIndex) {
            const int reversedIndex = bitReversalTable[currentIndex];
            if (currentIndex < reversedIndex) {
                std::swap(realComponents[currentIndex], realComponents[reversedIndex]);
                std::swap(imaginaryComponents[currentIndex], imaginaryComponents[reversedIndex]);
            }
        }

        for (int sublistLength = 2; sublistLength <= fftSize; sublistLength <<= 1) {
            const int halfSublistLength = sublistLength >> 1;
            const int twiddleStride = fftSize / sublistLength;

            for (int blockStart = 0; blockStart < fftSize; blockStart += sublistLength) {
                for (int elementIndex = 0; elementIndex < halfSublistLength; ++elementIndex) {
                    // Table lookup instead of the running complex multiply the
                    // original used, which accumulated rounding error across the
                    // butterfly and pulled in the slow std::complex multiply path.
                    const int twiddleIndex = elementIndex * twiddleStride;
                    const float twiddleReal = twiddleCosine[twiddleIndex];
                    const float twiddleImaginary = twiddleSine[twiddleIndex];

                    const int evenPosition = blockStart + elementIndex;
                    const int oddPosition = evenPosition + halfSublistLength;

                    const float oddReal = realComponents[oddPosition] * twiddleReal -
                                          imaginaryComponents[oddPosition] * twiddleImaginary;
                    const float oddImaginary = realComponents[oddPosition] * twiddleImaginary +
                                               imaginaryComponents[oddPosition] * twiddleReal;

                    realComponents[oddPosition] = realComponents[evenPosition] - oddReal;
                    imaginaryComponents[oddPosition] = imaginaryComponents[evenPosition] - oddImaginary;
                    realComponents[evenPosition] += oddReal;
                    imaginaryComponents[evenPosition] += oddImaginary;
                }
            }
        }
    }

    int fftSize;
    std::vector<float> windowTable;
    std::vector<float> twiddleCosine, twiddleSine;
    std::vector<int> bitReversalTable;
    std::vector<float> realComponents, imaginaryComponents, binMagnitudes;
    std::vector<BinRange> bandBinRanges;
    std::vector<float> bandTiltWeights;
};

// ---------------------------------------------------------------------------
// Effect
// ---------------------------------------------------------------------------

// The settings as the program before clamped them: the band count can be no
// more than the grid's width, the top frequency no more than half the rate.
struct SpectroSettings {
    float verticalZoom;
    int requestedBandCount;
    float minimumFrequencyThreshold;
    float maximumFrequencyThreshold;
    float minimumAgcThreshold;
    float scrollRowsPerSecond;
    float dynamicRangeDecibels;
};

// The settings for a grid `configuredGridWidth` wide.
SpectroSettings spectroSettingsFor(int configuredGridWidth) {
    SpectroSettings settings;
    settings.verticalZoom = std::max(0.01f, VERTICAL_ZOOM);
    settings.minimumFrequencyThreshold = std::max(1.0f, MINIMUM_FREQUENCY_HZ);
    settings.maximumFrequencyThreshold = std::clamp(MAXIMUM_FREQUENCY_HZ, settings.minimumFrequencyThreshold + 1.0f,
                                                    static_cast<float>(AUDIO_SAMPLE_RATE / 2));
    settings.requestedBandCount = std::clamp(REQUESTED_BAND_COUNT, 1, configuredGridWidth);
    settings.minimumAgcThreshold = std::max(0.0001f, MINIMUM_AGC_THRESHOLD);
    settings.scrollRowsPerSecond = SCROLL_ROWS_PER_SECOND;
    settings.dynamicRangeDecibels = std::max(0.0f, DYNAMIC_RANGE_DECIBELS);
    return settings;
}

class SpectroEffect : public Effect {
public:
    // Throws std::invalid_argument for a layout with no LEDs, or a frequency
    // range with no FFT bins.
    explicit SpectroEffect(const LedLayout& mappedLayout)
        : configuredGridWidth(gridDimensionFor(mappedLayout.getLogicalWidth(), FALLBACK_GRID_DIMENSION)),
          configuredGridHeight(gridDimensionFor(mappedLayout.getLogicalHeight(), FALLBACK_GRID_DIMENSION)),
          settings(spectroSettingsFor(configuredGridWidth)),
          spectrumAnalyzer(AUDIO_BLOCK_SIZE, settings.requestedBandCount, settings.minimumFrequencyThreshold,
                           settings.maximumFrequencyThreshold, AUDIO_SAMPLE_RATE),
          octaveBands(spectrumAnalyzer.getUsableBandCount()),
          canvas(configuredGridWidth, configuredGridHeight),
          ledMap(LedGridMap::proportional(mappedLayout, configuredGridWidth, configuredGridHeight)),
          frame(mappedLayout) {
        if (octaveBands <= 0) {
            throw std::invalid_argument("the frequency range contains no usable FFT bins");
        }
        if (mappedLayout.getPixels().empty() == true) {
            throw std::invalid_argument("layout produced no pixels, nothing to render");
        }

        starField.generateStars(configuredGridWidth, configuredGridHeight);
    }

    void run(EffectContext& context) override {
        AudioCapture audioCapture;
        audioCapture.startCapture("default", AUDIO_BLOCK_SIZE, ALSA_LATENCY_MICROSECONDS);

        std::vector<int16_t> capturedAudioBlock(AUDIO_BLOCK_SIZE, 0);
        std::vector<float> rawBandAmplitudes(octaveBands, 0.0f);
        std::vector<float> audioColumnPeakValues(octaveBands, 0.0f);
        float autoGainMaxPeak = settings.minimumAgcThreshold;

        FrameTimer frameTimer(FRAME_PERIOD_60_FPS);
        const auto initialApplicationStartTime = SteadyClock::now();
        auto previousFrameTimestamp = initialApplicationStartTime;
        // The stars' scroll and the colour cycle run on the animation's time, at
        // the speed the website sets. The bars, their decay and the auto gain stay
        // on real time, so they keep up with the music at any speed.
        EffectClock effectClock(context);

        const float columnsPerBand = static_cast<float>(configuredGridWidth) / octaveBands;

        const bool debugOutputEnabled = (std::getenv("SPECTRO_DEBUG") != nullptr);
        auto nextDebugReportTime = initialApplicationStartTime;
        int tallestBarThisSecond = 0;

        const float verticalZoom = settings.verticalZoom;
        const float minimumAgcThreshold = settings.minimumAgcThreshold;
        const float scrollRowsPerSecond = settings.scrollRowsPerSecond;
        const float dynamicRangeDecibels = settings.dynamicRangeDecibels;

        do {
            const auto currentRenderingTimestamp = SteadyClock::now();
            const double elapsedExecutionSeconds = effectClock.elapsedSeconds();
            const float deltaSeconds = std::min(
                std::chrono::duration<float>(currentRenderingTimestamp - previousFrameTimestamp).count(), 0.25f);
            previousFrameTimestamp = currentRenderingTimestamp;

            // Only transform when the capture thread has actually produced something
            // new; blocks arrive at about 43 Hz against a 60 Hz render loop.
            if (audioCapture.fetchFreshBlock(capturedAudioBlock)) {
                spectrumAnalyzer.analyzeBlock(capturedAudioBlock, rawBandAmplitudes);
            }

            float currentFrameMaximum = 0.0f;
            for (float bandAmplitude : rawBandAmplitudes) {
                currentFrameMaximum = std::max(currentFrameMaximum, bandAmplitude);
            }

            // Instant attack as before, but the release is now per second rather than
            // per frame, so the recovery speed no longer depends on the frame rate.
            if (currentFrameMaximum > autoGainMaxPeak) {
                autoGainMaxPeak = currentFrameMaximum;
            } else {
                autoGainMaxPeak *= std::pow(AGC_FRACTION_RETAINED_PER_SECOND, deltaSeconds);
            }
            autoGainMaxPeak = std::max(autoGainMaxPeak, minimumAgcThreshold);

            starField.renderInto(canvas, elapsedExecutionSeconds, scrollRowsPerSecond);

            // Time based rather than one hue step per frame, so the colour cycle runs
            // at the same speed whatever the loop is doing.
            const int activeGlobalHueState = static_cast<int>(
                std::fmod(elapsedExecutionSeconds * HUE_UNITS_PER_SECOND, static_cast<double>(MAX_COLOR_VALUE + 1)));
            const RgbColor activeBarDrawColor =
                colormath::hsv255ToRgb(activeGlobalHueState, MAX_COLOR_VALUE, MAX_COLOR_VALUE);

            const float peakDecayFactor = std::pow(PEAK_FRACTION_RETAINED_PER_SECOND, deltaSeconds);

            for (int bandIndex = 0; bandIndex < octaveBands; ++bandIndex) {
                const float amplitudeRatio = rawBandAmplitudes[bandIndex] / autoGainMaxPeak;

                float normalizedAmplitude;
                if (dynamicRangeDecibels > 0.0f) {
                    // Map [-range dB, 0 dB] onto [0, 1] of the panel height.
                    const float decibelsBelowPeak = 20.0f * std::log10(std::max(amplitudeRatio, 1e-7f));
                    normalizedAmplitude = std::clamp(1.0f + decibelsBelowPeak / dynamicRangeDecibels, 0.0f, 1.0f);
                } else {
                    normalizedAmplitude = amplitudeRatio;
                }

                float targetBarHeight = normalizedAmplitude * configuredGridHeight * verticalZoom;
                targetBarHeight = std::min(targetBarHeight, static_cast<float>(configuredGridHeight));

                if (targetBarHeight > audioColumnPeakValues[bandIndex]) {
                    audioColumnPeakValues[bandIndex] = targetBarHeight;
                } else {
                    audioColumnPeakValues[bandIndex] *= peakDecayFactor;
                }

                const int drawnHeight =
                    std::clamp(static_cast<int>(audioColumnPeakValues[bandIndex]), 0, configuredGridHeight);
                tallestBarThisSecond = std::max(tallestBarThisSecond, drawnHeight);
                if (drawnHeight <= 0) {
                    continue;
                }

                const int startColumn = static_cast<int>(bandIndex * columnsPerBand);
                // The last band now runs to the edge; previously a band count that did
                // not divide the width left a dead column on the right.
                const int endColumn = (bandIndex == octaveBands - 1)
                                          ? configuredGridWidth
                                          : static_cast<int>((bandIndex + 1) * columnsPerBand);

                for (int currentColumn = startColumn; currentColumn < endColumn; ++currentColumn) {
                    canvas.drawVerticalBar(currentColumn, drawnHeight, activeBarDrawColor);
                }
            }

            if (debugOutputEnabled && currentRenderingTimestamp >= nextDebugReportTime) {
                nextDebugReportTime = currentRenderingTimestamp + std::chrono::seconds(1);
                float loudestBand = 0.0f;
                for (float bandAmplitude : rawBandAmplitudes) {
                    loudestBand = std::max(loudestBand, bandAmplitude);
                }
                std::cerr << "[debug] blocks=" << audioCapture.getBlocksCaptured()
                          << " recoveries=" << audioCapture.getRecoveryCount()
                          << " peakSample=" << audioCapture.getLastPeakSampleLevel() << "/32767"
                          << " loudestBand=" << loudestBand
                          << " agc=" << autoGainMaxPeak
                          << " tallestBar=" << tallestBarThisSecond << "/" << configuredGridHeight << "\n";
                tallestBarThisSecond = 0;
            }

            ledMap.copyToFrame(canvas.cells(), frame);
            context.showFrame(frame.bytes());
        } while (frameTimer.waitForNextFrame(context));

        audioCapture.stopCapture();
    }

private:
    const int configuredGridWidth;
    const int configuredGridHeight;
    const SpectroSettings settings;
    SpectrumAnalyzer spectrumAnalyzer;
    const int octaveBands;
    StarField starField;
    GridCanvas canvas;
    const LedGridMap ledMap;
    LedFrame frame;
};

}  // namespace

std::unique_ptr<Effect> makeSpectroEffect(const LedLayout& layout, const EffectArguments&) {
    return std::make_unique<SpectroEffect>(layout);
}
