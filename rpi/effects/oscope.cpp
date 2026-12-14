// oscope.cpp — an oscilloscope trace of the microphone, in a cycling rainbow
//
// The trace follows the music at any speed; the website's speed slows only the
// colour cycle.

#include "audiocapture.h"
#include "effect.h"

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <cstdlib>
#include <string>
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

// Layouts with no logical size (none today) get this internal grid to sample from.
constexpr int FALLBACK_GRID_DIMENSION = 64;

constexpr int MAX_COLOR_VALUE = 255;
// how far the colour cycle moves each frame at real speed, of MAX_COLOR_VALUE + 1
constexpr double HUE_STEP_PER_FRAME = 2.0;
constexpr float HSV_SECTOR_SIZE = 43.0f;
constexpr int HSV_REMAINDER_MULTIPLIER = 6;
constexpr int COLOR_CHANNELS = 3;

constexpr int MAX_GRID_DIMENSION = 1024;

struct PixelColor { uint8_t redIntensity, greenIntensity, blueIntensity; };

inline PixelColor convertHsvToRgb(int hueValue, int saturationValue, int brightnessValue) {
    if (saturationValue == 0) return { static_cast<uint8_t>(brightnessValue), static_cast<uint8_t>(brightnessValue), static_cast<uint8_t>(brightnessValue) };
    
    uint8_t colorRegion = static_cast<uint8_t>(hueValue / HSV_SECTOR_SIZE);
    uint8_t colorRemainder = (hueValue - (colorRegion * static_cast<int>(HSV_SECTOR_SIZE))) * HSV_REMAINDER_MULTIPLIER;
    
    uint8_t pColor = (brightnessValue * (MAX_COLOR_VALUE - saturationValue)) >> 8;
    uint8_t qColor = (brightnessValue * (MAX_COLOR_VALUE - ((saturationValue * colorRemainder) >> 8))) >> 8;
    uint8_t tColor = (brightnessValue * (MAX_COLOR_VALUE - ((saturationValue * (MAX_COLOR_VALUE - colorRemainder)) >> 8))) >> 8;
    
    switch (colorRegion) {
        case 0: return {static_cast<uint8_t>(brightnessValue), tColor, pColor}; 
        case 1: return {qColor, static_cast<uint8_t>(brightnessValue), pColor};
        case 2: return {pColor, static_cast<uint8_t>(brightnessValue), tColor}; 
        case 3: return {pColor, qColor, static_cast<uint8_t>(brightnessValue)};
        case 4: return {tColor, pColor, static_cast<uint8_t>(brightnessValue)}; 
        default: return {static_cast<uint8_t>(brightnessValue), pColor, qColor};
    }
}

class DisplayBuffer {
public:
    int gridWidth, gridHeight;
    std::vector<PixelColor> pixelDataBuffer;

    DisplayBuffer(int targetWidth, int targetHeight) 
        : gridWidth(targetWidth), gridHeight(targetHeight), pixelDataBuffer(targetWidth * targetHeight, {0, 0, 0}) {}

    void clearBufferData() { 
        std::fill(pixelDataBuffer.begin(), pixelDataBuffer.end(), PixelColor{0, 0, 0}); 
    }

    void applyPixelColor(int targetColumn, int targetRow, PixelColor colorToApply) {
        if (targetColumn >= 0 && targetColumn < gridWidth && targetRow >= 0 && targetRow < gridHeight) {
            pixelDataBuffer[targetRow * gridWidth + targetColumn] = colorToApply;
        }
    }

    void drawLine(int x0, int y0, int x1, int y1, PixelColor color) {
        int dx = std::abs(x1 - x0), sx = x0 < x1 ? 1 : -1;
        int dy = -std::abs(y1 - y0), sy = y0 < y1 ? 1 : -1; 
        int err = dx + dy, e2;

        while (true) {
            applyPixelColor(x0, y0, color);
            if (x0 == x1 && y0 == y1) break;
            e2 = 2 * err;
            if (e2 >= dy) { err += dy; x0 += sx; }
            if (e2 <= dx) { err += dx; y0 += sy; }
        }
    }
};

// Clamps a layout's logical size into a grid size, with the fallback for none:
// gridDimensionFor(16) -> 16, gridDimensionFor(0) -> 64
int gridDimensionFor(int logicalDimension) {
    int requestedDimension = FALLBACK_GRID_DIMENSION;
    if (logicalDimension > 0) {
        requestedDimension = logicalDimension;
    }
    return std::clamp(requestedDimension, 1, MAX_GRID_DIMENSION);
}

class OscopeEffect : public Effect {
public:
    explicit OscopeEffect(const LedLayout& mappedLayout)
        : layoutPixels(mappedLayout.getPixels()),
          targetAspect(mappedLayout.getTargetAspect()),
          configuredGridWidth(gridDimensionFor(mappedLayout.getLogicalWidth())),
          configuredGridHeight(gridDimensionFor(mappedLayout.getLogicalHeight())),
          activeDisplayBuffer(configuredGridWidth, configuredGridHeight),
          outgoingNetworkPayload(mappedLayout.getFrameBytes(), 0),
          capturedAudioRawBuffer(AUDIO_BUFFER_SIZE, 0),
          smoothedWaveform(AUDIO_BUFFER_SIZE, 0.0f) {}

    // Each frame reads one block of audio, which takes about 23 ms, so the
    // frames follow the audio rather than the timer while there is sound.
    void run(EffectContext& context) override {
        BlockingAudioReader audioReader(MAX_ALSA_LATENCY_US);
        FrameTimer frameTimer(FRAME_PERIOD_60_FPS);

        do {
            activeDisplayBuffer.clearBufferData();
            audioReader.readBlock(capturedAudioRawBuffer);
            drawTrace();
            context.showFrame(outgoingNetworkPayload);
            advanceHue(context.speedFactor());
        } while (frameTimer.waitForNextFrame(context));
    }

private:
    // Draws the trace of the samples in capturedAudioRawBuffer into the payload.
    void drawTrace() {
        const float amplitudeDivision = AMPLITUDE_DIVISION;
        const int frequencyDivision = FREQUENCY_DIVISION;
        const float smoothingFactor = SMOOTHING_FACTOR;
        const float noiseGateThreshold = NOISE_GATE_THRESHOLD;

        // --- 1. Find Peak for Auto-Gain ---
        float currentFramePeak = 0.0f;
        for (size_t i = 0; i < AUDIO_BUFFER_SIZE; ++i) {
            float absSample = std::abs(static_cast<float>(capturedAudioRawBuffer[i]));
            if (absSample > currentFramePeak) {
                currentFramePeak = absSample;
            }
        }

        if (currentFramePeak > smoothedPeakAmplitude) {
            smoothedPeakAmplitude = smoothedPeakAmplitude + 0.6f * (currentFramePeak - smoothedPeakAmplitude); 
        } else {
            smoothedPeakAmplitude *= 0.98f; 
        }
        if (smoothedPeakAmplitude < 150.0f) smoothedPeakAmplitude = 150.0f;

        // --- NEW: Silence Detection ---
        bool isSilent = (currentFramePeak <= noiseGateThreshold);

        // --- 2. Oscilloscope Trigger ---
        int triggerIndex = 0;
    
        if (!isSilent) {
            float triggerThreshold = smoothedPeakAmplitude * 0.15f; 
            for (size_t i = 1; i < AUDIO_BUFFER_SIZE / 2; ++i) {
                float prevSample = static_cast<float>(capturedAudioRawBuffer[i-1]);
                float currSample = static_cast<float>(capturedAudioRawBuffer[i]);
                if (prevSample <= triggerThreshold && currSample > triggerThreshold) {
                    triggerIndex = i; 
                    break;
                }
            }
        }

        // --- 3. Map to Display with Temporal Smoothing & Noise Gate ---
        int displaySamples = (AUDIO_BUFFER_SIZE / 2) / frequencyDivision;
        int previousXCoord = 0;
        int previousYCoord = -1;

        for (int i = 0; i < displaySamples; ++i) {
            float targetAmplitude = 0.0f;

            if (!isSilent) {
                int sampleIndex = triggerIndex + i;
                if (sampleIndex >= static_cast<int>(AUDIO_BUFFER_SIZE)) sampleIndex = AUDIO_BUFFER_SIZE - 1;

                float rawSample = static_cast<float>(capturedAudioRawBuffer[sampleIndex]);
                targetAmplitude = (rawSample / smoothedPeakAmplitude) * amplitudeDivision;
                targetAmplitude = std::clamp(targetAmplitude, -1.0f, 1.0f);
            }

            smoothedWaveform[i] += (targetAmplitude - smoothedWaveform[i]) * smoothingFactor;
        
            float finalAmplitude = smoothedWaveform[i];
            finalAmplitude = std::clamp(finalAmplitude, -1.0f, 1.0f);

            int currentXCoord = static_cast<int>((static_cast<float>(i) / (displaySamples - 1)) * (configuredGridWidth - 1));
        
            int currentYCoord = static_cast<int>((-finalAmplitude + 1.0f) / 2.0f * (configuredGridHeight - 1));
            currentYCoord = std::clamp(currentYCoord, 0, configuredGridHeight - 1);

            int columnHueOffset = (currentXCoord * MAX_COLOR_VALUE) / configuredGridWidth;
            int finalHue = (activeGlobalHueState + columnHueOffset) % (MAX_COLOR_VALUE + 1);
            PixelColor activeDrawColor = convertHsvToRgb(finalHue, MAX_COLOR_VALUE, MAX_COLOR_VALUE);

            if (i == 0) {
                activeDisplayBuffer.applyPixelColor(currentXCoord, currentYCoord, activeDrawColor);
            } else {
                activeDisplayBuffer.drawLine(previousXCoord, previousYCoord, currentXCoord, currentYCoord, activeDrawColor);
            }
        
            previousXCoord = currentXCoord;
            previousYCoord = currentYCoord;
        }

        // --- 4. Map internal 2D buffer array to physical OPC vector using the video effect's aspect-aware centering ---
        std::fill(outgoingNetworkPayload.begin(), outgoingNetworkPayload.end(), 0);

        float bufferAspectRatio = static_cast<float>(activeDisplayBuffer.gridWidth) / static_cast<float>(activeDisplayBuffer.gridHeight);
        int croppedRenderWidth = activeDisplayBuffer.gridWidth;
        int croppedRenderHeight = activeDisplayBuffer.gridHeight;
        int renderOffsetX = 0;
        int renderOffsetY = 0;

        if (bufferAspectRatio > targetAspect) {
            croppedRenderWidth = static_cast<int>(activeDisplayBuffer.gridHeight * targetAspect);
            renderOffsetX = (activeDisplayBuffer.gridWidth - croppedRenderWidth) / 2;
        } else {
            croppedRenderHeight = static_cast<int>(activeDisplayBuffer.gridWidth / targetAspect);
            renderOffsetY = (activeDisplayBuffer.gridHeight - croppedRenderHeight) / 2;
        }

        for (const auto& physicalPixelTarget : layoutPixels) {
            int mappedPixelXCoord = renderOffsetX + static_cast<int>(physicalPixelTarget.normX * (croppedRenderWidth - 1));
            int mappedPixelYCoord = renderOffsetY + static_cast<int>(physicalPixelTarget.normY * (croppedRenderHeight - 1));
        
            mappedPixelXCoord = std::clamp(mappedPixelXCoord, 0, activeDisplayBuffer.gridWidth - 1);
            mappedPixelYCoord = std::clamp(mappedPixelYCoord, 0, activeDisplayBuffer.gridHeight - 1);
        
            PixelColor selectedPixelColor = activeDisplayBuffer.pixelDataBuffer[mappedPixelYCoord * activeDisplayBuffer.gridWidth + mappedPixelXCoord];
        
            int baseVectorIndex = physicalPixelTarget.opcIndex * COLOR_CHANNELS;
            outgoingNetworkPayload[baseVectorIndex]     = selectedPixelColor.redIntensity;
            outgoingNetworkPayload[baseVectorIndex + 1] = selectedPixelColor.greenIntensity;
            outgoingNetworkPayload[baseVectorIndex + 2] = selectedPixelColor.blueIntensity;
        }
    }

    // Moves the colour cycle HUE_STEP_PER_FRAME at real speed, and in proportion
    // at any other.
    void advanceHue(double speedFactor) {
        const double hueCycleLength = static_cast<double>(MAX_COLOR_VALUE + 1);
        const double hueStepThisFrame = HUE_STEP_PER_FRAME * speedFactor;
        globalHuePosition = std::fmod(globalHuePosition + hueStepThisFrame, hueCycleLength);
        activeGlobalHueState = static_cast<int>(globalHuePosition);
    }

    const std::vector<LedPixel>& layoutPixels;
    const float targetAspect;
    const int configuredGridWidth;
    const int configuredGridHeight;
    DisplayBuffer activeDisplayBuffer;
    std::vector<uint8_t> outgoingNetworkPayload;
    std::vector<int16_t> capturedAudioRawBuffer;
    std::vector<float> smoothedWaveform;
    int activeGlobalHueState = 0;
    double globalHuePosition = 0.0;
    float smoothedPeakAmplitude = 200.0f;
};

}  // namespace

std::unique_ptr<Effect> makeOscopeEffect(const LedLayout& layout, const EffectArguments&) {
    return std::make_unique<OscopeEffect>(layout);
}
