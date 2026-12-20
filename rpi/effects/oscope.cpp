// oscope.cpp — an oscilloscope trace of the microphone, in a cycling rainbow
//
// The trace is drawn on a grid the layout's logical size and copied to the LEDs
// through the grid cropped to the layout's aspect. It follows the music at any
// speed; the website's speed slows only the colour cycle, which steps once a
// frame by HUE_STEP_PER_FRAME times the speed.

#include "audiocapture.h"
#include "colormath.h"
#include "effect.h"
#include "effectclock.h"
#include "ledframe.h"

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <cstdlib>
#include <vector>

namespace {

constexpr unsigned int AUDIO_BUFFER_SIZE = 1024;
constexpr unsigned int MAX_ALSA_LATENCY_US = 20000;

// How the trace is drawn, as the website always ran it: twice the amplitude,
// a third of the samples across, a smooth line, and a quiet noise gate.
constexpr float AMPLITUDE_DIVISION = 2.0f;
constexpr int FREQUENCY_DIVISION = 3;
constexpr float SMOOTHING_FACTOR = 0.6f;
constexpr float NOISE_GATE_THRESHOLD = 10.0f;

// The auto gain: how fast it follows a louder peak and lets a quieter one go,
// and the lowest peak it scales to.
constexpr float PEAK_ATTACK_SHARE = 0.6f;
constexpr float PEAK_RELEASE_FACTOR = 0.98f;
constexpr float PEAK_FLOOR = 150.0f;
constexpr float INITIAL_PEAK = 200.0f;
// The trigger: the trace starts where the signal first rises through this
// share of the peak, within the first half of the block.
constexpr float TRIGGER_SHARE = 0.15f;

// Layouts with no logical size (none today) get this internal grid to sample from.
constexpr int FALLBACK_GRID_DIMENSION = 64;

constexpr int MAX_COLOR_VALUE = 255;
// how far the colour cycle moves each frame at real speed, of MAX_COLOR_VALUE + 1
constexpr double HUE_STEP_PER_FRAME = 2.0;

class OscopeEffect : public Effect {
public:
    explicit OscopeEffect(const LedLayout& mappedLayout)
        : gridWidth(gridDimensionFor(mappedLayout.getLogicalWidth(), FALLBACK_GRID_DIMENSION)),
          gridHeight(gridDimensionFor(mappedLayout.getLogicalHeight(), FALLBACK_GRID_DIMENSION)),
          canvas(gridWidth, gridHeight),
          ledMap(LedGridMap::croppedToAspect(mappedLayout, gridWidth, gridHeight)),
          frame(mappedLayout),
          capturedSamples(AUDIO_BUFFER_SIZE, 0),
          smoothedWaveform(AUDIO_BUFFER_SIZE, 0.0f) {}

    // Each frame reads one block of audio, which takes about 23 ms, so the
    // frames follow the audio rather than the timer while there is sound.
    void run(EffectContext& context) override {
        BlockingAudioReader audioReader(MAX_ALSA_LATENCY_US);
        FrameTimer frameTimer(FRAME_PERIOD_60_FPS);

        do {
            canvas.fill(RgbColor{0, 0, 0});
            audioReader.readBlock(capturedSamples, context.stopWakeDescriptor());
            drawTrace();
            ledMap.copyToFrame(canvas.cells(), frame);
            context.showFrame(frame.bytes());
            advanceHue(context.speedFactor());
        } while (frameTimer.waitForNextFrame(context));
    }

private:
    // Follows the block's peak with the auto gain; returns the block's own peak.
    float updatePeak() {
        float blockPeak = 0.0f;
        for (size_t sampleIndex = 0; sampleIndex < AUDIO_BUFFER_SIZE; ++sampleIndex) {
            float sampleMagnitude = std::abs(static_cast<float>(capturedSamples[sampleIndex]));
            if (sampleMagnitude > blockPeak) {
                blockPeak = sampleMagnitude;
            }
        }

        if (blockPeak > smoothedPeakAmplitude) {
            const float peakRise = blockPeak - smoothedPeakAmplitude;
            smoothedPeakAmplitude = smoothedPeakAmplitude + PEAK_ATTACK_SHARE * peakRise;
        } else {
            smoothedPeakAmplitude *= PEAK_RELEASE_FACTOR;
        }
        if (smoothedPeakAmplitude < PEAK_FLOOR) {
            smoothedPeakAmplitude = PEAK_FLOOR;
        }
        return blockPeak;
    }

    // Where the trace starts: the first rise through the trigger level in the
    // first half of the block, or 0 when there is none.
    int findTriggerIndex() const {
        const float triggerThreshold = smoothedPeakAmplitude * TRIGGER_SHARE;
        for (size_t sampleIndex = 1; sampleIndex < AUDIO_BUFFER_SIZE / 2; ++sampleIndex) {
            const float previousSample = static_cast<float>(capturedSamples[sampleIndex - 1]);
            const float currentSample = static_cast<float>(capturedSamples[sampleIndex]);
            if (previousSample <= triggerThreshold && currentSample > triggerThreshold) {
                return static_cast<int>(sampleIndex);
            }
        }
        return 0;
    }

    // Draws the trace of the samples in capturedSamples onto the canvas.
    void drawTrace() {
        const float blockPeak = updatePeak();
        const bool isSilent = (blockPeak <= NOISE_GATE_THRESHOLD);
        int triggerIndex = 0;
        if (isSilent == false) {
            triggerIndex = findTriggerIndex();
        }

        // Map the samples across the grid, smoothed over time, the noise gated.
        const int displaySamples = (AUDIO_BUFFER_SIZE / 2) / FREQUENCY_DIVISION;
        int previousColumn = 0;
        int previousRow = -1;

        for (int sampleIndex = 0; sampleIndex < displaySamples; ++sampleIndex) {
            float targetAmplitude = 0.0f;
            if (isSilent == false) {
                int readIndex = triggerIndex + sampleIndex;
                if (readIndex >= static_cast<int>(AUDIO_BUFFER_SIZE)) {
                    readIndex = AUDIO_BUFFER_SIZE - 1;
                }
                const float rawSample = static_cast<float>(capturedSamples[readIndex]);
                targetAmplitude = (rawSample / smoothedPeakAmplitude) * AMPLITUDE_DIVISION;
                targetAmplitude = std::clamp(targetAmplitude, -1.0f, 1.0f);
            }

            smoothedWaveform[sampleIndex] += (targetAmplitude - smoothedWaveform[sampleIndex]) * SMOOTHING_FACTOR;
            const float finalAmplitude = std::clamp(smoothedWaveform[sampleIndex], -1.0f, 1.0f);

            const float acrossShare = static_cast<float>(sampleIndex) / (displaySamples - 1);
            const int column = static_cast<int>(acrossShare * (gridWidth - 1));
            int row = static_cast<int>((-finalAmplitude + 1.0f) / 2.0f * (gridHeight - 1));
            row = std::clamp(row, 0, gridHeight - 1);

            const int columnHueOffset = (column * MAX_COLOR_VALUE) / gridWidth;
            const int columnHue = (hueLevel + columnHueOffset) % (MAX_COLOR_VALUE + 1);
            const RgbColor traceColor = colormath::hsv255ToRgb(columnHue, MAX_COLOR_VALUE, MAX_COLOR_VALUE);

            if (sampleIndex == 0) {
                canvas.setPixel(column, row, traceColor);
            } else {
                canvas.drawLine(previousColumn, previousRow, column, row, traceColor);
            }
            previousColumn = column;
            previousRow = row;
        }
    }

    // Moves the colour cycle HUE_STEP_PER_FRAME at real speed, and in proportion
    // at any other.
    void advanceHue(double speedFactor) {
        const double hueCycleLength = static_cast<double>(MAX_COLOR_VALUE + 1);
        const double hueStepThisFrame = HUE_STEP_PER_FRAME * speedFactor;
        huePosition = std::fmod(huePosition + hueStepThisFrame, hueCycleLength);
        hueLevel = static_cast<int>(huePosition);
    }

    const int gridWidth;
    const int gridHeight;
    GridCanvas canvas;
    const LedGridMap ledMap;
    LedFrame frame;
    std::vector<int16_t> capturedSamples;
    std::vector<float> smoothedWaveform;
    int hueLevel = 0;
    double huePosition = 0.0;
    float smoothedPeakAmplitude = INITIAL_PEAK;
};

}  // namespace

std::unique_ptr<Effect> makeOscopeEffect(const LedLayout& layout, const EffectArguments&) {
    return std::make_unique<OscopeEffect>(layout);
}
