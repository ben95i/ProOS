// ws281xoutput.cpp — pixelserver's output straight to WS2812 LEDs on GPIO 18
//
// Pipeline:
//   8-bit input -> fade below real speed (FrameBlender) -> tone curve and
//   brightness (buildScaleTable) -> spatiotemporal dither (Ditherer,
//   ws281xdither.h) -> 8-bit WS2812 value, in wiring order
//
// While it has work (a new frame, a brightness, a fade, a dither still
// settling) the output renders on the pacer's cadence; idle, it sleeps until a
// frame, a change of level or the stop wakes it (FrameStore::wakeOutput()).
//
// The rpi_ws281x "hardware brightness" field is NOT a hardware register: the
// library multiplies every channel by (brightness + 1) / 256 in software while
// it builds the DMA bit pattern. Using it would re-quantise the dithered output,
// so the channel brightness is pinned to 255 and the power limit is folded into
// the software scale instead.

#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <iostream>
#include <stdexcept>
#include <string>
#include <thread>
#include <vector>

#include <ws2811/ws2811.h>

#include "effectspeed.h"
#include "frameblender.h"
#include "pixeloutput.h"
#include "shutdownsignal.h"
#include "textparse.h"
#include "ws281xdither.h"

namespace {

// GPIO 18 is PWM0. rpi_ws281x accepts 12/18 (PWM0), 13/19 (PWM1), 21/31 (PCM)
// and 10 (SPI). Changing this without changing DMA_CHANNEL is usually fine.
constexpr int GPIO_OUTPUT_PIN = 18;
// Range 0-14. 10 is the conventional safe pick. Avoid channels the kernel is
// already using; channel 5 in particular has been linked to SD-card corruption
// on some models. If ws2811_init fails with an allocation error, try 9 or 11.
constexpr int DMA_CHANNEL = 10;
// One of WS2811_STRIP_{RGB,RBG,GRB,GBR,BRG,BGR} or SK6812_STRIP_{RGBW,...}.
// GRB is correct for standard WS2812B. An RGBW type also needs
// WS2812_BITS_PER_LED changed to 32.
constexpr int LED_STRIP_TYPE = WS2811_STRIP_GRB;
constexpr int INITIAL_BRIGHTNESS = 255;
// Range 1-1024. Rejects an implausible WxH before it reaches the mapping tables.
constexpr int MAX_MATRIX_DIMENSION = 512;
// Range 1-21845 (the largest frame LedLayout makes, 65535 bytes / 3). The practical
// limit is far lower: wire time is 30 us per LED, so 2000 LEDs alone caps the
// refresh near 16 Hz.
constexpr int MAX_TOTAL_LED_COUNT = 4096;
constexpr int DEFAULT_MATRIX_DIMENSION = 16;

// --- Refresh Rate Derivation ---
// A WS2812 needs 24 bits per LED at WS2811_TARGET_FREQ, plus a latch gap;
// rpi_ws281x uses a 300 us reset window (LED_RESET_WAIT_TIME). That sets a hard
// wire ceiling, which is what actually binds on large panels.
// Fixed by the protocol: 24 for RGB parts, 32 for RGBW (SK6812) parts.
constexpr double WS2812_BITS_PER_LED = 24.0;
// Range 0.00005-0.001 s. Must not be shorter than the latch time rpi_ws281x
// actually enforces, or the derived rate will overrun the wire.
constexpr double WS2812_RESET_SECONDS = 0.000300;
// Range 0.50-0.95. Slack left for the render maths, the DMA poll loop and
// scheduler jitter. Above ~0.95 the adaptive pacer will be backing off
// constantly; below ~0.7 you are giving away refresh rate for nothing.
constexpr double REFRESH_HEADROOM = 0.88;
// Range 24-250 Hz. On small panels the wire is not the limit the LED is. A
// WS2812B restarts its internal PWM counter (~400 Hz on classic dies) every
// time it latches, so the last PWM cycle before each latch is truncated. The
// resulting duty-cycle error grows with the update rate and its phase drifts,
// which shows up as slow whole-panel brightness beating. 60 is the safe value
// for classic dies; V5/2020 parts run ~2 kHz internally and tolerate more.
constexpr double DEFAULT_TARGET_HZ = 60.0;
// Range 10 Hz to DEFAULT_TARGET_HZ. Advisory only: it prints a warning and
// never raises the rate, because the wire ceiling cannot be exceeded.
constexpr double MIN_REFRESH_HZ = 50.0;

// --- Dither and Brightness ---
// Range 0-64 output LSBs. The level at and above which a pixel dithers purely
// in time: exact per-pixel average, no spatial grain. Below it the work shifts
// to spatial error diffusion, which holds a steady value rather than toggling
// 0<->1. 0 disables the spatial path entirely.
constexpr float TEMPORAL_CROSSOVER_LEVEL = 4.0f;
// Range 1.0-3.2. How the brightness slider maps to light output. 1.0 is a
// straight multiply: a 20% slider setting really is 20% of full output, so 51
// of the 255 levels stay available and solid colours stay solid. Raising it
// evens out how the slider *feels* but costs real output: at 3.0 (roughly the
// CIE lightness curve) a 20% setting is only 3% of full, leaving 7 levels,
// which is where dim colours break into dots.
constexpr float SLIDER_RESPONSE_GAMMA = 1.5f;
// Range 0.0-0.05 as a fraction of full luminance. Floors the master scale so
// the panel never goes completely dark at the bottom of the slider: the slider
// then spans MIN_LUMINANCE_FLOOR to 1.0 instead of 0.0 to 1.0. Above ~0.02 the
// bottom of the slider stops feeling dim at all.
constexpr float MIN_LUMINANCE_FLOOR = 0.008f;

// The slider's share of full output: a level 0-255 raised to `responseGamma`.
// sliderToScale(255, 1.5f) -> 1.0, sliderToScale(51, 1.0f) -> 0.2
float sliderToScale(int sliderValue, float responseGamma) {
    const float normalized = std::clamp(sliderValue, 0, 255) / 255.0f;
    if (responseGamma == 1.0f) {
        return normalized;
    }
    return std::pow(normalized, std::max(0.1f, responseGamma));
}

// Fixed-cadence loop timer that resyncs instead of spinning when a deadline is
// missed, backs the rate off if the work consistently overruns, and works its
// way back to the target rate once the overrun has passed.
//
//   FramePacer pacer;
//   pacer.start(60.0);
//   while (...) { ... render ...; pacer.noteFrameRendered(); pacer.waitForNextFrame(); }
class FramePacer {
public:
    // Starts the cadence at `targetHz` from now.
    void start(double targetHz) {
        const double safeHz = std::max(1.0, targetHz);
        interval = std::chrono::nanoseconds(static_cast<long long>(1e9 / safeHz));
        targetInterval = interval;
        slowestInterval = interval * 3;  // never back off past a third of the target
        deadline = std::chrono::steady_clock::now();
        framesInWindow = 0;
        lateFramesInWindow = 0;
    }

    // Counts a rendered frame, and every 512 frames backs the rate off when
    // more than a tenth came late, or steps it back toward the target when none did.
    void noteFrameRendered() {
        framesInWindow = framesInWindow + 1;
        if (std::chrono::steady_clock::now() > (deadline + interval)) {
            lateFramesInWindow = lateFramesInWindow + 1;
        }
        if (framesInWindow < 512) {
            return;
        }
        if (lateFramesInWindow > (framesInWindow / 10) && interval < slowestInterval) {
            interval += (interval / 20);
            if (interval > slowestInterval) {
                interval = slowestInterval;
            }
        } else if (lateFramesInWindow == 0 && interval > targetInterval) {
            // A clean window: step back toward the target. Without this every
            // busy spell slowed the refresh for good, so a server left running
            // for weeks ended up at a third of its rate until it was restarted.
            interval -= (interval / 40);
            if (interval < targetInterval) {
                interval = targetInterval;
            }
        }
        framesInWindow = 0;
        lateFramesInWindow = 0;
    }

    // Starts the cadence again from now, after the output has been idle, so the
    // first frame after the wait goes out at once and the next a frame later.
    void restartFromNow() {
        deadline = std::chrono::steady_clock::now();
    }

    // Sleeps until the next frame is due.
    void waitForNextFrame() {
        deadline += interval;
        const auto rightNow = std::chrono::steady_clock::now();
        if (deadline < rightNow) {
            deadline = rightNow;  // resync instead of spinning to catch up
        }
        std::this_thread::sleep_until(deadline);
    }

    // The rate now: currentHz() -> 60.0
    double currentHz() const {
        if (interval.count() <= 0) {
            return 0.0;
        }
        return 1e9 / static_cast<double>(interval.count());
    }

private:
    std::chrono::steady_clock::time_point deadline{};
    std::chrono::nanoseconds interval{0};
    std::chrono::nanoseconds targetInterval{0};
    std::chrono::nanoseconds slowestInterval{0};
    int framesInWindow = 0;
    int lateFramesInWindow = 0;
};

// The refresh rate the wire allows for `ledCount` LEDs, at most DEFAULT_TARGET_HZ.
double computeRefreshHz(int ledCount) {
    const double transmitBits = static_cast<double>(ledCount) * WS2812_BITS_PER_LED;
    const double transmitSeconds = transmitBits / WS2811_TARGET_FREQ;
    const double frameSeconds = transmitSeconds + WS2812_RESET_SECONDS;
    const double wireCeilingHz = 1.0 / frameSeconds;
    // The wire ceiling is a hard physical limit, so it always wins: on a very
    // large panel the achievable rate simply lands below MIN_REFRESH_HZ.
    const double usableCeilingHz = wireCeilingHz * REFRESH_HEADROOM;
    const double refreshHz = std::min(usableCeilingHz, DEFAULT_TARGET_HZ);
    if (refreshHz < MIN_REFRESH_HZ) {
        std::cerr << "Note: " << ledCount << " LEDs cap the refresh at " << refreshHz
                  << " Hz; dithering quality will suffer below ~60 Hz\n";
    }
    return refreshHz;
}

class Ws281xOutput : public PixelOutput {
public:
    Ws281xOutput(const std::string& gridGeometry, const std::string& powerLimitText, const std::string& rotationText) {
        parseSettings(gridGeometry, powerLimitText, rotationText);
        generatePhysicalLookupTable();

        std::memset(&ledStripDriver, 0, sizeof(ws2811_t));
        ledStripDriver.freq = WS2811_TARGET_FREQ;
        ledStripDriver.dmanum = DMA_CHANNEL;
        ledStripDriver.channel[0].gpionum = GPIO_OUTPUT_PIN;
        ledStripDriver.channel[0].count = totalLedCount;
        ledStripDriver.channel[0].strip_type = LED_STRIP_TYPE;
        ledStripDriver.channel[0].brightness = 255;

        const ws2811_return_t initResult = ws2811_init(&ledStripDriver);
        if (initResult != WS2811_SUCCESS) {
            throw std::runtime_error(std::string("ws2811_init failed: ") + ws2811_get_return_t_str(initResult));
        }
        showBlack();
    }

    // Leaves the LEDs dark and releases the DMA hardware.
    ~Ws281xOutput() override {
        showBlack();
        ws2811_fini(&ledStripDriver);
    }

    Ws281xOutput(const Ws281xOutput&) = delete;
    Ws281xOutput& operator=(const Ws281xOutput&) = delete;

    int initialBrightness() const override { return INITIAL_BRIGHTNESS; }

    void run(FrameStore& frameStore, const PixelLevels& levels) override {
        // Plain fixed 2.8 gamma, as the original server used. Setting
        // panelTone.gammaFloor below gammaFull enables shadow compression at very
        // low headroom; it lifts dark detail but desaturates, so it stays off.
        ToneCurve panelTone;
        uint32_t scaledOutputTable[256];
        int lastBrightnessLevel = levels.brightness.load(std::memory_order_relaxed);
        buildScaleTable(masterScaleForSlider(lastBrightnessLevel), panelTone, scaledOutputTable);

        FramePacer pacer;
        pacer.start(computeRefreshHz(totalLedCount));
        std::cerr << "Panel " << matrixWidth << "x" << matrixHeight << " (" << totalLedCount
                  << " LEDs), refresh " << pacer.currentHz() << " Hz\n";

        const size_t frameByteCount = static_cast<size_t>(totalLedCount) * 3;
        std::vector<uint8_t> incomingFrame;
        std::vector<uint8_t> localRenderBuffer(frameByteCount, 0);
        std::vector<uint8_t> blendedRenderBuffer(frameByteCount, 0);
        std::vector<uint8_t> ditheredBuffer(frameByteCount, 0);
        FrameBlender panelBlender;
        panelBlender.takeFrame(localRenderBuffer.data(), localRenderBuffer.size(), std::chrono::steady_clock::now(),
                               false);
        uint32_t seenSequence = 0;
        bool renderPending = true;
        bool isIdle = false;

        while (isShutdownRequested() == false) {
            bool isNewFrame = false;
            if (isIdle == true) {
                isNewFrame = frameStore.waitForNewer(seenSequence, incomingFrame, FrameStore::NO_DEADLINE);
                pacer.restartFromNow();
            } else {
                isNewFrame = frameStore.takeIfNewer(seenSequence, incomingFrame);
            }

            const int currentBrightnessLevel = levels.brightness.load(std::memory_order_relaxed);
            if (currentBrightnessLevel != lastBrightnessLevel) {
                buildScaleTable(masterScaleForSlider(currentBrightnessLevel), panelTone, scaledOutputTable);
                lastBrightnessLevel = currentBrightnessLevel;
                renderPending = true;
            }

            // below real speed, each change of picture is faded in
            const int currentSpeedLevel = levels.speed.load(std::memory_order_relaxed);
            const double speedFactor = effectspeed::speedFactorForLevel(currentSpeedLevel);
            const bool smoothing = speedFactor < 1.0;

            const auto now = std::chrono::steady_clock::now();
            if (isNewFrame == true) {
                // A shorter frame leaves the LEDs past its end as they were.
                const size_t copyLength = std::min(incomingFrame.size(), frameByteCount);
                std::copy(incomingFrame.begin(), incomingFrame.begin() + static_cast<long>(copyLength),
                          localRenderBuffer.begin());
                panelBlender.takeFrame(localRenderBuffer.data(), localRenderBuffer.size(), now, smoothing);
                renderPending = true;
            }

            const bool hasWork = (renderPending == true) || (panelBlender.isFading() == true);
            if (hasWork == false) {
                isIdle = true;
                continue;
            }
            isIdle = false;
            const bool isFading = panelBlender.renderFrame(now, smoothing, blendedRenderBuffer.data());
            const bool isDitherSteady =
                panelDitherer.render(blendedRenderBuffer.data(), scaledOutputTable, ditheredBuffer.data());
            writeLeds(ditheredBuffer);
            ws2811_render(&ledStripDriver);
            // WS2812s latch and hold, so once the dither settles and no fade
            // runs there is nothing left to send until new data or a new
            // brightness arrives.
            renderPending = (isDitherSteady == false) || (isFading == true);
            pacer.noteFrameRendered();
            pacer.waitForNextFrame();
        }
    }

private:
    // Reads the grid's size ("16x16grid" -> 16 x 16), the power limit and the
    // rotation, keeping the default for any that is missing or invalid.
    void parseSettings(const std::string& gridGeometry, const std::string& powerLimitText,
                       const std::string& rotationText) {
        int parsedWidth = 0;
        int parsedHeight = 0;
        int fieldsRead = std::sscanf(gridGeometry.c_str(), "%dx%d", &parsedWidth, &parsedHeight);
        bool isSizeValid = (fieldsRead == 2) && parsedWidth > 0 && parsedHeight > 0 &&
                           parsedWidth <= MAX_MATRIX_DIMENSION && parsedHeight <= MAX_MATRIX_DIMENSION &&
                           (parsedWidth * parsedHeight) <= MAX_TOTAL_LED_COUNT;
        if (isSizeValid == true) {
            matrixWidth = parsedWidth;
            matrixHeight = parsedHeight;
        } else {
            std::cerr << "Invalid geometry '" << gridGeometry << "', using " << matrixWidth << "x" << matrixHeight
                      << "\n";
        }
        totalLedCount = matrixWidth * matrixHeight;

        if (powerLimitText.empty() == false) {
            int parsedLimit = 255;
            if (parseWholeNumber(powerLimitText, parsedLimit)) {
                int clampedLimit = std::clamp(parsedLimit, 1, 255);
                powerLimitScale = static_cast<float>(clampedLimit) / 255.0f;
            } else {
                std::cerr << "Invalid power limit '" << powerLimitText << "', using 255\n";
            }
        }

        if (rotationText.empty() == false) {
            int parsedRotation = 0;
            if (parseWholeNumber(rotationText, parsedRotation)) {
                int wrappedRotation = parsedRotation % 360;
                int positiveRotation = (wrappedRotation + 360) % 360;
                bool isRightAngle = positiveRotation == 0 || positiveRotation == 90 || positiveRotation == 180 ||
                                    positiveRotation == 270;
                if (isRightAngle == true) {
                    uiRotationDeg = positiveRotation;
                } else {
                    std::cerr << "Rotation must be 0/90/180/270, using 0\n";
                }
            }
        }
    }

    // Perceptual slider position, floored so the output need not reach full
    // black, then scaled by the power limit.
    float masterScaleForSlider(int sliderValue) const {
        const float response = sliderToScale(sliderValue, SLIDER_RESPONSE_GAMMA);
        const float floored = MIN_LUMINANCE_FLOOR + (response * (1.0f - MIN_LUMINANCE_FLOOR));
        return floored * powerLimitScale;
    }

    // Maps each pixel of the (rotated) picture to its LED on the serpentine
    // wiring, and gives the ditherer a threshold mask keyed to the panel.
    void generatePhysicalLookupTable() {
        physicalLookupTable.resize(totalLedCount);
        std::vector<uint8_t> panelMask(totalLedCount);
        const bool isQuarterTurn = (uiRotationDeg == 90 || uiRotationDeg == 270);
        const int canvasWidth = isQuarterTurn ? matrixHeight : matrixWidth;
        const int canvasHeight = isQuarterTurn ? matrixWidth : matrixHeight;

        for (int iteratorIndex = 0; iteratorIndex < totalLedCount; ++iteratorIndex) {
            const int sourceX = iteratorIndex % canvasWidth;
            const int sourceY = iteratorIndex / canvasWidth;
            int rotatedX = 0;
            int rotatedY = 0;
            switch (uiRotationDeg) {
                case 90:
                    rotatedX = (matrixWidth - 1) - sourceY;
                    rotatedY = sourceX;
                    break;
                case 180:
                    rotatedX = (matrixWidth - 1) - sourceX;
                    rotatedY = (matrixHeight - 1) - sourceY;
                    break;
                case 270:
                    rotatedX = sourceY;
                    rotatedY = (matrixHeight - 1) - sourceX;
                    break;
                default:
                    rotatedX = sourceX;
                    rotatedY = sourceY;
                    break;
            }

            // the wiring runs the even rows (0, 2, 4...) backwards
            int physicalX = rotatedX;
            if ((rotatedY % 2) == 0) {
                physicalX = (matrixWidth - 1) - rotatedX;
            }
            const int finalIndex = (rotatedY * matrixWidth) + physicalX;
            physicalLookupTable[iteratorIndex] = static_cast<uint16_t>(std::clamp(finalIndex, 0, totalLedCount - 1));
            // Keyed to the panel's geometric position, not the wire order, so the
            // noise pattern stays spatially coherent on the panel under rotation.
            panelMask[iteratorIndex] = computeOrderedThreshold(rotatedX, rotatedY);
        }
        panelDitherer.configure(canvasWidth, canvasHeight, TEMPORAL_CROSSOVER_LEVEL);
        panelDitherer.setMask(panelMask);
    }

    // Writes a dithered RGB frame into the driver's LED words, in wiring order.
    void writeLeds(const std::vector<uint8_t>& ditheredBuffer) {
        uint32_t* const ledOutput = ledStripDriver.channel[0].leds;
        const uint16_t* const mapTable = physicalLookupTable.data();
        const uint8_t* const dithered = ditheredBuffer.data();
        for (int pixelIndex = 0; pixelIndex < totalLedCount; ++pixelIndex) {
            const int byteOffset = pixelIndex * 3;
            const uint32_t redBits = static_cast<uint32_t>(dithered[byteOffset]) << 16;
            const uint32_t greenBits = static_cast<uint32_t>(dithered[byteOffset + 1]) << 8;
            const uint32_t blueBits = static_cast<uint32_t>(dithered[byteOffset + 2]);
            ledOutput[mapTable[pixelIndex]] = redBits | greenBits | blueBits;
        }
    }

    // Turns every LED off at once.
    void showBlack() {
        std::memset(ledStripDriver.channel[0].leds, 0, static_cast<size_t>(totalLedCount) * sizeof(ws2811_led_t));
        ws2811_render(&ledStripDriver);
    }

    int matrixWidth = DEFAULT_MATRIX_DIMENSION;
    int matrixHeight = DEFAULT_MATRIX_DIMENSION;
    int totalLedCount = DEFAULT_MATRIX_DIMENSION * DEFAULT_MATRIX_DIMENSION;
    int uiRotationDeg = 0;
    float powerLimitScale = 1.0f;
    ws2811_t ledStripDriver;
    std::vector<uint16_t> physicalLookupTable;
    Ditherer panelDitherer;
};

}  // namespace

std::unique_ptr<PixelOutput> makeWs281xOutput(const std::string& gridGeometry, const std::string& powerLimitText,
                                              const std::string& rotationText) {
    return std::make_unique<Ws281xOutput>(gridGeometry, powerLimitText, rotationText);
}
