// effectrunner.cpp — runs one effect at a time and keeps what the pixels show
// (see effectrunner.h)

#include "effectrunner.h"

#include <cctype>
#include <cstdio>
#include <exception>
#include <filesystem>
#include <iostream>
#include <system_error>
#include <vector>

#include <sys/eventfd.h>
#include <unistd.h>

#include "effectspeed.h"
#include "ledframe.h"

namespace {

const char* const STATE_OFF = "off";
const char* const STATE_ACTIVE = "active";
const char* const STATE_PAUSED = "paused";
const char* const STATE_COLOR = "color";

// The command that sets a colour, which the website may also send as an effect
// name (hex, with the colour as its argument).
const char* const HEX_COLOR_COMMAND = "hex";
const size_t HEX_COLOR_DIGITS = 6;

// A video name is a plain file name: isValidVideoName("fire") -> true,
// isValidVideoName("../x") -> false.
bool isValidVideoName(const std::string& videoName) {
    if (videoName.empty() == true) {
        return false;
    }
    bool hasParentStep = videoName.find("..") != std::string::npos;
    bool hasSlash = videoName.find('/') != std::string::npos;
    bool hasBackslash = videoName.find('\\') != std::string::npos;
    return (hasParentStep == false) && (hasSlash == false) && (hasBackslash == false);
}

// Reads RRGGBB: exactly six hex digits.
// parseHexColor("ff8800", rgb) -> true, rgb 0xFF8800; parseHexColor("12zzzz", rgb) -> false
bool parseHexColor(const std::string& hexColor, uint32_t& rgbColor) {
    if (hexColor.length() != HEX_COLOR_DIGITS) {
        return false;
    }
    for (char hexCharacter : hexColor) {
        if (std::isxdigit(static_cast<unsigned char>(hexCharacter)) == 0) {
            return false;
        }
    }
    rgbColor = static_cast<uint32_t>(std::stoul(hexColor, nullptr, 16));
    return true;
}

// The colour as the status gives it: toUpperHex("ff8800") -> "FF8800"
std::string toUpperHex(const std::string& hexColor) {
    std::string upperColor = hexColor;
    for (char& hexCharacter : upperColor) {
        hexCharacter = static_cast<char>(std::toupper(static_cast<unsigned char>(hexCharacter)));
    }
    return upperColor;
}

// Text as a JSON string, quotes included: jsonString("a\"b") -> "\"a\\\"b\""
std::string jsonString(const std::string& text) {
    std::string quoted = "\"";
    for (char character : text) {
        unsigned char byteValue = static_cast<unsigned char>(character);
        if (character == '"' || character == '\\') {
            quoted.push_back('\\');
            quoted.push_back(character);
        } else if (byteValue < 0x20) {
            char escapedControl[8];
            std::snprintf(escapedControl, sizeof(escapedControl), "\\u%04x", byteValue);
            quoted += escapedControl;
        } else {
            quoted.push_back(character);
        }
    }
    quoted.push_back('"');
    return quoted;
}

// A JSON string, or null for empty text: jsonStringOrNull("") -> "null"
std::string jsonStringOrNull(const std::string& text) {
    if (text.empty() == true) {
        return "null";
    }
    return jsonString(text);
}

}  // namespace

// ---------------------------------------------------------------------------
// RunContext
// ---------------------------------------------------------------------------

EffectRunner::RunContext::RunContext(FrameStore& frameStoreTarget, const PixelLevels& levelSource)
    : frameStore(frameStoreTarget), levels(levelSource) {
    // Without it an audio effect still stops, after its next read.
    stopEventDescriptor = eventfd(0, EFD_NONBLOCK | EFD_CLOEXEC);
}

EffectRunner::RunContext::~RunContext() {
    if (stopEventDescriptor >= 0) {
        close(stopEventDescriptor);
    }
}

void EffectRunner::RunContext::showFrame(const uint8_t* frameBytes, size_t byteCount) {
    // A frame drawn after the stop could land over the picture that follows.
    if (stopRequested() == true) {
        return;
    }
    frameStore.publish(frameBytes, byteCount);
}

bool EffectRunner::RunContext::sleepUntil(SteadyClock::time_point wakeTime) {
    std::unique_lock<std::mutex> stopLock(stopMutex);
    stopSignal.wait_until(stopLock, wakeTime, [this] { return isStopRequested; });
    return isStopRequested == false;
}

bool EffectRunner::RunContext::stopRequested() const {
    std::lock_guard<std::mutex> stopLock(stopMutex);
    return isStopRequested;
}

double EffectRunner::RunContext::speedFactor() const {
    int speedLevel = levels.speed.load(std::memory_order_relaxed);
    return effectspeed::speedFactorForLevel(speedLevel);
}

int EffectRunner::RunContext::stopWakeDescriptor() const {
    return stopEventDescriptor;
}

void EffectRunner::RunContext::requestStop() {
    {
        std::lock_guard<std::mutex> stopLock(stopMutex);
        isStopRequested = true;
    }
    stopSignal.notify_all();
    if (stopEventDescriptor >= 0) {
        const uint64_t stopCount = 1;
        ssize_t writtenBytes = write(stopEventDescriptor, &stopCount, sizeof(stopCount));
        (void)writtenBytes;
    }
}

// ---------------------------------------------------------------------------
// EffectRunner
// ---------------------------------------------------------------------------

EffectRunner::EffectRunner(const LedLayout& displayLayout, FrameStore& frameStoreTarget,
                           const PixelLevels& levelSource, const std::string& videoFolder)
    : layout(displayLayout), frameStore(frameStoreTarget), levels(levelSource), videoDirectory(videoFolder) {
    // The pixels start dark, as ledparser.js cleared them on its first command.
    publishSolidColor(0);
}

EffectRunner::~EffectRunner() {
    stopEffect();
}

std::string EffectRunner::play(const std::string& name, const EffectArguments& arguments) {
    // A video by an effect's name plays in its place, as before.
    if (isValidVideoName(name) == true) {
        std::string videoPath = videoDirectory + "/" + name + ".mp4";
        std::error_code fileSystemError;
        bool isVideoFile = std::filesystem::is_regular_file(videoPath, fileSystemError);
        if (isVideoFile == true) {
            startEffect(makeVideoEffect(layout, videoPath), name);
            std::cout << "pixelserver: playing video " << name << std::endl;
            return "{\"status\":\"success\", \"message\":\"Playing: " + name + ".mp4\"}";
        }
    }

    EffectFactory makeEffect = findEffectFactory(name);
    if (makeEffect != nullptr) {
        std::unique_ptr<Effect> newEffect;
        try {
            newEffect = makeEffect(layout, arguments);
        } catch (const std::exception& creationError) {
            // As an effect program that exited at once: the effect before is
            // stopped, its frame held, and the status shows this one paused.
            std::cerr << "pixelserver: " << name << " not started: " << creationError.what() << std::endl;
            stopEffect();
            recordStatus(STATE_PAUSED, name, "");
            return "Binary Effect: " + name;
        }
        startEffect(std::move(newEffect), name);
        std::cout << "pixelserver: playing " << name << std::endl;
        return "Binary Effect: " + name;
    }

    if (name == HEX_COLOR_COMMAND) {
        return showColor(arguments.text("color"));
    }
    return "invalid effect name!";
}

std::string EffectRunner::showColor(const std::string& hexColor) {
    stopEffect();
    uint32_t rgbColor = 0;
    bool isValidColor = parseHexColor(hexColor, rgbColor);
    if (isValidColor == false) {
        // The effect is stopped all the same and its frame held, as the
        // website has always seen it.
        pauseActiveStatus();
        return "Set Color to #: " + hexColor;
    }

    publishSolidColor(rgbColor);
    if (rgbColor == 0) {
        recordStatus(STATE_OFF, "", "");
    } else {
        recordStatus(STATE_COLOR, "", toUpperHex(hexColor));
    }
    return "Set Color to #: " + hexColor;
}

std::string EffectRunner::pause() {
    stopEffect();
    // a colour, or pixels already off, stay as they were
    pauseActiveStatus();
    return "paused";
}

std::string EffectRunner::stop() {
    stopEffect();
    publishSolidColor(0);
    recordStatus(STATE_OFF, "", "");
    std::cout << "pixelserver: stopped" << std::endl;
    return "stopped";
}

std::string EffectRunner::statusJson() const {
    std::string state;
    std::string effect;
    std::string color;
    {
        std::lock_guard<std::mutex> statusLock(statusMutex);
        state = statusState;
        effect = statusEffect;
        color = statusColor;
    }
    int brightness = levels.brightness.load(std::memory_order_relaxed);
    int speed = levels.speed.load(std::memory_order_relaxed);

    std::string statusText = "{\"effect\":" + jsonStringOrNull(effect);
    statusText += ",\"state\":" + jsonString(state);
    statusText += ",\"color\":" + jsonStringOrNull(color);
    statusText += ",\"brightness\":" + std::to_string(brightness);
    statusText += ",\"speed\":" + std::to_string(speed);
    statusText += "}";
    return statusText;
}

void EffectRunner::startEffect(std::unique_ptr<Effect> effect, const std::string& effectName) {
    stopEffect();

    unsigned long runNumber = 0;
    {
        // Active before the thread starts, so an effect that ends at once is
        // still seen ending.
        std::lock_guard<std::mutex> statusLock(statusMutex);
        currentRunNumber = currentRunNumber + 1;
        runNumber = currentRunNumber;
        statusState = STATE_ACTIVE;
        statusEffect = effectName;
        statusColor.clear();
    }

    runningEffect = std::move(effect);
    runningContext = std::make_unique<RunContext>(frameStore, levels);
    Effect& effectToRun = *runningEffect;
    RunContext& contextToRun = *runningContext;
    effectThread = std::thread(&EffectRunner::runEffect, this, std::ref(effectToRun), std::ref(contextToRun),
                               runNumber, effectName);
}

void EffectRunner::stopEffect() {
    if (runningContext == nullptr) {
        return;
    }
    runningContext->requestStop();
    if (effectThread.joinable() == true) {
        effectThread.join();
    }
    runningEffect.reset();
    runningContext.reset();
}

void EffectRunner::runEffect(Effect& effect, RunContext& context, unsigned long runNumber,
                             const std::string& effectName) {
    try {
        effect.run(context);
    } catch (const std::exception& runError) {
        std::cerr << "pixelserver: " << effectName << " failed: " << runError.what() << std::endl;
    }

    if (context.stopRequested() == true) {
        return;
    }
    // Ended on its own: its last frame stays, as a pause leaves it.
    std::lock_guard<std::mutex> statusLock(statusMutex);
    bool isStillShown = (currentRunNumber == runNumber);
    bool isActive = (statusState == STATE_ACTIVE);
    if (isStillShown == true && isActive == true) {
        statusState = STATE_PAUSED;
    }
}

void EffectRunner::publishSolidColor(uint32_t rgbColor) {
    const uint8_t redLevel = static_cast<uint8_t>((rgbColor >> 16) & 0xFF);
    const uint8_t greenLevel = static_cast<uint8_t>((rgbColor >> 8) & 0xFF);
    const uint8_t blueLevel = static_cast<uint8_t>(rgbColor & 0xFF);

    // Unmapped indexes stay black.
    LedFrame solidFrame(layout);
    const RgbColor solidColor = {redLevel, greenLevel, blueLevel};
    for (const LedPixel& mappedPixel : layout.getPixels()) {
        solidFrame.setLed(mappedPixel, solidColor);
    }
    frameStore.publish(solidFrame.bytes().data(), solidFrame.bytes().size());
}

void EffectRunner::recordStatus(const std::string& state, const std::string& effect, const std::string& color) {
    std::lock_guard<std::mutex> statusLock(statusMutex);
    statusState = state;
    statusEffect = effect;
    statusColor = color;
}

void EffectRunner::pauseActiveStatus() {
    std::lock_guard<std::mutex> statusLock(statusMutex);
    if (statusState == STATE_ACTIVE) {
        statusState = STATE_PAUSED;
    }
}
