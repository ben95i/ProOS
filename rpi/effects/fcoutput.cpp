// fcoutput.cpp — pixelserver's output to the Fadecandy server (fcserver)
//
// Frames are rescaled to the current brightness, faded in below real speed,
// dithered and forwarded to fcserver on 127.0.0.1:7891 as OPC channel 0, as
// fcproxy did.
//
// Why brightness is a plain linear multiply here and not a gamma curve:
// fcserver already applies its own gamma + whitepoint LUT and expands to 16-bit
// before the Fadecandy firmware dithers it. Applying a second gamma here
// stacks the exponents — 2.2 here on top of fcserver's 2.5 gives an effective
// 5.5 — which is what crushes the bottom of the range. Working in fcserver's
// code space instead, a luminance scale S is exactly a linear code multiply of
// S^(1/gamma), because the power law commutes. At 1% luminance that leaves ~40
// distinct codes rather than ~2, and the dither recovers the fraction below the
// last code, so the effective depth is closer to 12 bits.

#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstdint>
#include <iostream>
#include <vector>

#include <unistd.h>

#include "effectspeed.h"
#include "opcutils.h"
#include "pixeloutput.h"

namespace {

constexpr uint16_t OPC_TARGET_PORT = 7891;
constexpr const char* LOOPBACK_IP = "127.0.0.1";
constexpr int INITIAL_BRIGHTNESS = 175;
constexpr int CONNECT_TIMEOUT_MS = 1000;
constexpr int RECONNECT_BACKOFF_MS = 500;
constexpr uint8_t OUTPUT_CHANNEL = 0;

// The original code never let the output reach zero: at slider 0 it still
// emitted 10% in its own post-gamma code space, which fcserver's 2.5 gamma
// turned into roughly 0.3% luminance. Kept at that luminance so the panel
// behaves the same at the bottom of the slider.
constexpr float MIN_LUMINANCE_FLOOR = 0.003f;

constexpr double OUTPUT_HZ = 60.0;
// The gamma in fcserver's config (fc.<ledtype>.json); it must match or the
// brightness scaling is off.
constexpr float FCSERVER_GAMMA = 2.5f;

// Fadecandy interpolates between frames and dithers to 16 bits in firmware, so
// a temporally dithered code never reads as flicker. That makes it safe to keep
// almost every pixel on the temporal path, where the per-pixel time average is
// exact and there is no spatial grain; only the darkest few codes fall back to
// spatial diffusion, which is what preserves structure when codes run out.
constexpr float CROSSOVER_LEVEL = 3.0f;

// Even with nothing changing, the frame is re-sent at this interval. It is
// not needed to hold the image — fcserver keeps the last frame — but fcserver
// times its frame interpolation from the gap between arriving frames. After a
// long silence that estimate goes stale, and the next frame (a brightness
// change on a still image, say) can ramp in slowly instead of applying at once.
// Four frames a second of 1.7 kB keeps the estimate fresh for free.
constexpr int KEEPALIVE_INTERVAL_MS = 250;

// Luminance scale for the slider, floored so the output never goes fully dark.
float sliderToLuminanceScale(int sliderValue) {
    const float perceptual = opcutils::sliderToPerceptualScale(sliderValue);
    return MIN_LUMINANCE_FLOOR + (perceptual * (1.0f - MIN_LUMINANCE_FLOOR));
}

// A luminance scale S becomes a linear multiply of S^(1/gamma) in the code space
// fcserver expects, because its LUT raises the code to that same gamma.
float sliderToCodeScale(int sliderValue) {
    const float luminanceScale = sliderToLuminanceScale(sliderValue);
    const float inverseGamma = 1.0f / std::max(1.0f, FCSERVER_GAMMA);
    return std::pow(luminanceScale, inverseGamma);
}

// The connection to fcserver, made again after a failure at most every
// RECONNECT_BACKOFF_MS. Output thread only.
class FcserverLink {
public:
    ~FcserverLink() { dropConnection(); }

    // Sends one set-pixels message; false when fcserver could not take it.
    bool sendPixels(const uint8_t* payload, size_t payloadLength) {
        if (ensureConnected() == false) {
            return false;
        }
        uint8_t header[opcutils::OPC_HEADER_LEN];
        opcutils::writePixelHeader(header, OUTPUT_CHANNEL, payloadLength);
        bool isHeaderSent = opcutils::sendAll(socketDescriptor, header, opcutils::OPC_HEADER_LEN);
        if (isHeaderSent == false) {
            dropConnection();
            return false;
        }
        bool isPayloadSent = opcutils::sendAll(socketDescriptor, payload, payloadLength);
        if (isPayloadSent == false) {
            dropConnection();
            return false;
        }
        return true;
    }

private:
    bool ensureConnected() {
        if (socketDescriptor >= 0) {
            return true;
        }
        const auto now = std::chrono::steady_clock::now();
        if (now < nextRetryTime) {
            return false;
        }
        socketDescriptor = opcutils::connectTo(LOOPBACK_IP, OPC_TARGET_PORT, CONNECT_TIMEOUT_MS);
        if (socketDescriptor < 0) {
            nextRetryTime = now + std::chrono::milliseconds(RECONNECT_BACKOFF_MS);
            return false;
        }
        if (announcedOnce == false) {
            std::cerr << "Connected to fcserver on port " << OPC_TARGET_PORT << "\n";
            announcedOnce = true;
        }
        return true;
    }

    void dropConnection() {
        if (socketDescriptor >= 0) {
            ::close(socketDescriptor);
            socketDescriptor = -1;
            nextRetryTime = std::chrono::steady_clock::now() + std::chrono::milliseconds(RECONNECT_BACKOFF_MS);
        }
    }

    int socketDescriptor = -1;
    bool announcedOnce = false;
    std::chrono::steady_clock::time_point nextRetryTime{};
};

class FadecandyOutput : public PixelOutput {
public:
    int initialBrightness() const override { return INITIAL_BRIGHTNESS; }

    void run(FrameStore& frameStore, const PixelLevels& levels) override {
        // fcserver applies the gamma, so the output's own curve is linear. It only
        // bends below a couple of codes of headroom, where a straight line would
        // leave the picture as isolated dots.
        opcutils::ToneCurve linearTone;
        linearTone.gammaFull = 1.0f;
        linearTone.gammaFloor = 1.0f;  // equal to gammaFull: no shadow compression
        linearTone.headroomFull = 24.0f;
        linearTone.headroomFloor = 2.0f;

        int lastBrightnessLevel = levels.brightness.load(std::memory_order_relaxed);
        opcutils::buildScaleTable(sliderToCodeScale(lastBrightnessLevel), linearTone, scaleTable);

        opcutils::FramePacer pacer;
        pacer.start(OUTPUT_HZ);
        uint32_t seenSequence = 0;

        while (opcutils::isRunning.load(std::memory_order_relaxed)) {
            const int currentBrightnessLevel = levels.brightness.load(std::memory_order_relaxed);
            const bool brightnessChanged = (currentBrightnessLevel != lastBrightnessLevel);
            if (brightnessChanged == true) {
                opcutils::buildScaleTable(sliderToCodeScale(currentBrightnessLevel), linearTone, scaleTable);
                lastBrightnessLevel = currentBrightnessLevel;
            }

            // below real speed, each change of picture is faded in
            const int currentSpeedLevel = levels.speed.load(std::memory_order_relaxed);
            const double speedFactor = effectspeed::speedFactorForLevel(currentSpeedLevel);
            const bool smoothing = speedFactor < 1.0;

            bool isNewFrame = frameStore.takeIfNewer(seenSequence, renderSource);
            if (isNewFrame == true) {
                emitPending = true;
            }

            bool didWork = emitFrame(smoothing, brightnessChanged);
            if (didWork == true) {
                pacer.noteFrameRendered();
            }
            pacer.waitForNextFrame();
        }
    }

private:
    // Sets the ditherer up for a frame of `payloadLength` bytes, when its size
    // changed: one strip of every pixel.
    void configureIfNeeded(size_t payloadLength) {
        const int pixelCount = static_cast<int>(payloadLength / 3);
        if (pixelCount == configuredPixels && pixelCount > 0) {
            return;
        }
        const int rowWidth = pixelCount;
        const int rowCount = 1;
        ditherer.configure(rowWidth, rowCount, CROSSOVER_LEVEL);
        renderOutput.assign(static_cast<size_t>(pixelCount) * 3, 0);
        configuredPixels = pixelCount;
        ditherSteady = false;

        std::cerr << "Channel configured: " << pixelCount << " pixels, dither grid " << rowWidth << "x"
                  << rowCount << "\n";
    }

    // One output cycle: fades, dithers and sends the frame when anything about it
    // changed or the keepalive is due. True when a frame went out.
    bool emitFrame(bool smoothing, bool brightnessChanged) {
        if (renderSource.size() < 3) {
            return false;
        }
        const auto now = std::chrono::steady_clock::now();
        if (emitPending == true) {
            blender.takeFrame(renderSource.data(), renderSource.size(), now, smoothing);
        }
        const bool keepaliveDue = (now - lastEmitTime) >= std::chrono::milliseconds(KEEPALIVE_INTERVAL_MS);
        bool isUnchanged = (emitPending == false) && ditherSteady && (fading == false) &&
                           (brightnessChanged == false) && (keepaliveDue == false);
        if (isUnchanged == true) {
            return false;  // nothing changed, dither settled, no fade, keepalive not due
        }

        configureIfNeeded(renderSource.size());
        const size_t payloadLength = static_cast<size_t>(configuredPixels) * 3;
        if (payloadLength == 0) {
            return false;
        }

        // The blender holds the whole frame as sent; the ditherer reads the
        // pixels configured from it, which is all of it but a stray odd byte.
        const size_t blendedLength = blender.frameLength();
        if (blendedSource.size() != blendedLength) {
            blendedSource.assign(blendedLength, 0);
        }
        fading = blender.renderFrame(now, smoothing, blendedSource.data());
        ditherSteady = ditherer.render(blendedSource.data(), scaleTable, renderOutput.data());
        emitPending = false;

        fcserverLink.sendPixels(renderOutput.data(), payloadLength);
        lastEmitTime = now;
        return true;
    }

    // Output thread only, as is everything below.
    FcserverLink fcserverLink;
    uint32_t scaleTable[256] = {0};
    std::vector<uint8_t> renderSource;
    std::vector<uint8_t> blendedSource;  // renderSource as the blender shows it now
    std::vector<uint8_t> renderOutput;
    opcutils::FrameBlender blender;
    opcutils::Ditherer ditherer;
    int configuredPixels = 0;
    bool emitPending = false;
    bool ditherSteady = true;
    bool fading = false;
    std::chrono::steady_clock::time_point lastEmitTime{};
};

}  // namespace

std::unique_ptr<PixelOutput> makeFadecandyOutput() {
    return std::make_unique<FadecandyOutput>();
}
