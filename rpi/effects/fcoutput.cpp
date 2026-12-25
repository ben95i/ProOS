// fcoutput.cpp — pixelserver's output to a Fadecandy board over USB
//
// The output thread waits for the effect's next frame and sends it the moment
// it lands: faded in below real speed (FrameBlender), copied to its
// place on the board (fadecandy::FramePacker) and sent in one USB transfer
// (fadecandy::Device). The board's firmware does the rest at about 400 Hz:
// it interpolates between frames, maps each channel through the colour LUT
// and dithers the 16-bit result onto the strips.
//
// The board's wiring comes from the LED type's shape (fcdevice.h: rings, strips,
// grids), and the power limit scales the LUT's light under the brightness.
//
// The brightness lives in that LUT, not in the frame. A luminance scale S
// makes each entry 65535 × S × (whitepoint × level)^2.5: the same light
// fcserver gave a frame whose codes were scaled by S^(1/2.5), but the firmware
// now gets all 16 bits instead of a code already dithered to 8 bits here. A
// brightness change sends the LUT again (1.6 kB) and no frame.
//
// The firmware fades each new frame in over the time between the two frames
// before it. That smooths a stream of frames (an effect, a fade), as it did
// through fcserver. A frame after a pause would fade in over the whole pause,
// so it is sent twice: the second copy leaves the firmware's two frames the
// same and shows the picture at once.
//
// At start the board's chip is restarted (Device::restartBoard()), so a fault a
// reboot of the Pi left in its packet buffers is gone before the first frame.
//
// Idle, nothing is sent and the loop sleeps until a frame, a change of
// brightness or the stop wakes it (FrameStore::wakeOutput()), with a timer only
// for a fade frame, a send to try again or a board to look for. The board keeps
// showing the last frame, also once pixelserver has stopped.

#include <algorithm>
#include <chrono>
#include <cstdint>
#include <memory>
#include <stdexcept>
#include <string>
#include <vector>

#include "effectspeed.h"
#include "fcdevice.h"
#include "frameblender.h"
#include "pixeloutput.h"
#include "shutdownsignal.h"

namespace {

using SteadyClock = std::chrono::steady_clock;

constexpr int INITIAL_BRIGHTNESS = 175;

// The slider never takes the output to zero: at 0 it still gives about 0.3% of
// the light, as the output through fcserver did.
constexpr float MIN_LUMINANCE_FLOOR = 0.003f;

// Range 30-120 Hz. How often a fade below real speed is drawn.
constexpr double FADE_FRAMES_PER_SECOND = 60.0;
// Range 10-100 ms. How soon a config, LUT or frame the board did not take is
// sent again.
constexpr int SEND_RETRY_MS = 25;
// Range 30-100 ms. Frames closer together than this are a stream, which the
// firmware interpolates; 50 ms keeps a 20 fps video smooth. A frame after a
// longer gap is sent twice and shown at once.
constexpr int STREAM_GAP_MS = 50;
// The board's defaults: dithering, interpolation, and its LED lit by USB
// activity.
constexpr uint8_t FIRMWARE_FLAGS = 0;

// A fade is mixed in the light the LUT gives, so both use one gamma.
static_assert(fadecandy::LUT_GAMMA == BLEND_LIGHT_GAMMA, "the blend and the LUT must share a gamma");

// The CIE 1931 lightness curve: a slider level 0-255 as a share of full light,
// perceptually even. sliderToPerceptualScale(255) -> 1.0, (128) -> about 0.19
float sliderToPerceptualScale(int sliderValue) {
    const float lightness = (std::clamp(sliderValue, 0, 255) / 255.0f) * 100.0f;
    if (lightness <= 8.0f) {
        return lightness / 903.3f;
    }
    const float cubeRoot = (lightness + 16.0f) / 116.0f;
    return cubeRoot * cubeRoot * cubeRoot;
}

// Luminance scale 0-1 for a brightness slider level 0-255, floored so the
// output never goes fully dark: sliderToLuminanceScale(255) == 1.0
double sliderToLuminanceScale(int sliderValue) {
    const float perceptualScale = sliderToPerceptualScale(sliderValue);
    const float floorShare = 1.0f - MIN_LUMINANCE_FLOOR;
    const float flooredScale = MIN_LUMINANCE_FLOOR + (perceptualScale * floorShare);
    return static_cast<double>(flooredScale);
}

class FadecandyOutput : public PixelOutput {
public:
    // Drives a board wired as `layoutToDrive`, its light scaled by `powerLimit` (0-1).
    FadecandyOutput(const fadecandy::BoardLayout& layoutToDrive, float powerLimit)
        : boardLayout(layoutToDrive), powerLimitScale(powerLimit) {}

    // Builds the board map for frames of `frameBytes` bytes; false when the
    // layout does not fit them.
    bool configure(size_t frameBytes) { return framePacker.configure(boardLayout, frameBytes); }

    int initialBrightness() const override { return INITIAL_BRIGHTNESS; }

    void run(FrameStore& frameStore, const PixelLevels& levels) override {
        brightnessLevel = levels.brightness.load(std::memory_order_relaxed);
        fadecandy::buildLutPackets(boardLayout.whitepoint, luminanceScaleFor(brightnessLevel), lutPackets);
        uint32_t seenSequence = 0;

        device.restartBoard();
        while (isShutdownRequested() == false) {
            const SteadyClock::time_point wakeTime = nextWakeTime(SteadyClock::now());
            const bool isNewFrame = frameStore.waitForNewer(seenSequence, renderSource, wakeTime);
            const SteadyClock::time_point now = SteadyClock::now();

            updateBrightness(levels);

            // below real speed, each change of picture is faded in
            const int speedLevel = levels.speed.load(std::memory_order_relaxed);
            const double speedFactor = effectspeed::speedFactorForLevel(speedLevel);
            const bool isSmoothing = speedFactor < 1.0;

            bool isRenderDue = false;
            if (isNewFrame == true) {
                blender.takeFrame(renderSource.data(), renderSource.size(), now, isSmoothing);
                isRenderDue = true;
            }
            const bool isFadeFrameDue = isFading && (now >= nextFadeTime);
            if (isFadeFrameDue == true) {
                isRenderDue = true;
            }
            if (isRenderDue == true) {
                renderFrame(now, isSmoothing);
            }

            openBoardIfNeeded(now);
            sendPending(now);
        }
    }

private:
    // The LUT's light scale for a brightness level: the slider's curve times
    // the power limit (exactly the slider's curve at the default 255).
    double luminanceScaleFor(int sliderValue) const {
        const double sliderScale = sliderToLuminanceScale(sliderValue);
        const double powerLimit = static_cast<double>(powerLimitScale);
        return sliderScale * powerLimit;
    }

    // When the loop next has work without a new frame or a wake: the next fade
    // frame while fading, a retry while the board has not taken everything, a
    // look for the board while it is closed; otherwise never.
    SteadyClock::time_point nextWakeTime(SteadyClock::time_point now) const {
        SteadyClock::time_point wakeTime = FrameStore::NO_DEADLINE;
        if (isFading == true) {
            wakeTime = std::min(wakeTime, nextFadeTime);
        }
        if (device.isOpen() == false) {
            wakeTime = std::min(wakeTime, device.nextOpenAttemptTime());
        } else {
            const bool isAnythingUnsent = isConfigUnsent || isLutUnsent || isFrameUnsent;
            if (isAnythingUnsent == true) {
                wakeTime = std::min(wakeTime, now + std::chrono::milliseconds(SEND_RETRY_MS));
            }
        }
        return wakeTime;
    }

    // Rebuilds the LUT when the brightness slider moved, to be sent next.
    void updateBrightness(const PixelLevels& levels) {
        const int currentLevel = levels.brightness.load(std::memory_order_relaxed);
        if (currentLevel == brightnessLevel) {
            return;
        }
        brightnessLevel = currentLevel;
        fadecandy::buildLutPackets(boardLayout.whitepoint, luminanceScaleFor(brightnessLevel), lutPackets);
        isLutUnsent = true;
    }

    // Draws the picture to show now into the frame packets, to be sent next.
    void renderFrame(SteadyClock::time_point now, bool isSmoothing) {
        const size_t frameLength = blender.frameLength();
        if (frameLength == 0) {
            return;
        }
        if (blendedSource.size() != frameLength) {
            blendedSource.assign(frameLength, 0);
        }
        isFading = blender.renderFrame(now, isSmoothing, blendedSource.data());
        framePacker.pack(blendedSource.data(), blendedSource.size(), framePackets);
        const auto fadeFrameInterval =
            std::chrono::duration_cast<SteadyClock::duration>(std::chrono::duration<double>(1.0 / FADE_FRAMES_PER_SECOND));
        nextFadeTime = now + fadeFrameInterval;
        hasFrame = true;
        isFrameUnsent = true;
    }

    // Opens the board when it is closed; a board just opened (at start, or
    // plugged back in) is sent its config, its LUT and the picture again.
    void openBoardIfNeeded(SteadyClock::time_point now) {
        const bool isOpened = device.tryOpen(now);
        if (isOpened == false) {
            return;
        }
        isConfigUnsent = true;
        isLutUnsent = true;
        isFrameUnsent = hasFrame;
    }

    // Sends what the board has not had yet, in order: config, LUT, frame. What
    // fails is sent again on a later pass.
    void sendPending(SteadyClock::time_point now) {
        if (device.isOpen() == false) {
            return;
        }
        if (isConfigUnsent == true) {
            const bool isSent = device.send(configPacket.data(), configPacket.size());
            if (isSent == false) {
                return;
            }
            isConfigUnsent = false;
        }
        if (isLutUnsent == true) {
            const bool isSent = device.send(lutPackets.data(), lutPackets.size());
            if (isSent == false) {
                return;
            }
            isLutUnsent = false;
        }
        if (isFrameUnsent == true) {
            const auto sinceLastFrame = now - lastFrameSendTime;
            const bool isAfterPause = sinceLastFrame > std::chrono::milliseconds(STREAM_GAP_MS);
            const bool isSent = device.send(framePackets.data(), framePackets.size());
            if (isSent == false) {
                return;
            }
            if (isAfterPause == true) {
                device.send(framePackets.data(), framePackets.size());
            }
            lastFrameSendTime = now;
            isFrameUnsent = false;
        }
    }

    // Output thread only, as is everything below.
    const fadecandy::BoardLayout boardLayout;
    const float powerLimitScale;
    fadecandy::FramePacker framePacker;
    fadecandy::Device device;
    const fadecandy::ConfigPacket configPacket = fadecandy::buildConfigPacket(FIRMWARE_FLAGS);
    fadecandy::PacketBlock lutPackets{};
    fadecandy::PacketBlock framePackets = fadecandy::emptyFramePackets();
    FrameBlender blender;
    std::vector<uint8_t> renderSource;
    std::vector<uint8_t> blendedSource;  // renderSource as the blender shows it now
    int brightnessLevel = 0;
    bool isFading = false;
    bool hasFrame = false;
    bool isConfigUnsent = false;
    bool isLutUnsent = false;
    bool isFrameUnsent = false;
    SteadyClock::time_point nextFadeTime{};
    SteadyClock::time_point lastFrameSendTime{};
};

}  // namespace

std::unique_ptr<PixelOutput> makeFadecandyOutput(const LedLayout& layout, const OutputSettings& settings) {
    fadecandy::BoardLayout boardLayout;
    std::string failureReason;
    const bool isWired = fadecandy::buildBoardLayout(layout, boardLayout, failureReason);
    if (isWired == false) {
        throw std::runtime_error("the Fadecandy cannot drive this LED type: " + failureReason);
    }
    auto fadecandyOutput = std::make_unique<FadecandyOutput>(boardLayout, settings.powerLimitScale);
    const bool isConfigured = fadecandyOutput->configure(layout.getFrameBytes());
    if (isConfigured == false) {
        throw std::runtime_error("the LED type does not fit its Fadecandy wiring");
    }
    return fadecandyOutput;
}
