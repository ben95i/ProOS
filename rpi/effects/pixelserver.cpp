// pixelserver.cpp — runs the LED effects and drives the pixels on a LED Pi
//
// One program holds everything the pixels need: the effects (effects.cpp and
// one file each), the videos (video.cpp), the output to the LEDs
// (fcoutput.cpp or ws281xoutput.cpp) and the control API ledparser.js calls
// (controlserver.h, 127.0.0.1:7892). It runs one effect at a time on a thread
// of its own, and the output on another.
//
// Usage (rpi-pixelserver.service, as root, from /opt/rpi/effects):
//   pixelserver fadecandy <ledtype>                       to fcserver on :7891
//   pixelserver ws281x <ledtype> [powerLimit] [rotation]  to WS2812s on GPIO 18
//
//   ledtype     93ringinv, 3x60strips, 16x16grid... (ledtype.txt)
//   powerLimit  1-255, scales the WS2812 output (default 255)
//   rotation    0, 90, 180 or 270 degrees for a WS2812 grid (default 0)
//
// It sets the output up as root (the WS2812 DMA hardware), then runs as
// www-data. Videos are read from videos/ in the working directory.

#include <exception>
#include <iostream>
#include <memory>
#include <string>
#include <thread>

#include <unistd.h>

#include "controlserver.h"
#include "effectrunner.h"
#include "ledlayout.h"
#include "opcutils.h"
#include "pixeloutput.h"

namespace {

constexpr uint16_t CONTROL_PORT = 7892;
const char* const OUTPUT_FADECANDY = "fadecandy";
const char* const OUTPUT_WS281X = "ws281x";
const char* const SERVICE_USER = "www-data";
const char* const VIDEO_DIRECTORY = "videos";

// The argument at `argumentIndex`, or empty text when it was not given:
// argumentOrEmpty(argc, argv, 3) -> "40"
std::string argumentOrEmpty(int argumentCount, char** argumentValues, int argumentIndex) {
    if (argumentIndex < argumentCount) {
        return argumentValues[argumentIndex];
    }
    return "";
}

// Makes the output the first argument names; nullptr, having said why, when
// it cannot.
std::unique_ptr<PixelOutput> makeOutput(const std::string& outputName, const std::string& ledType,
                                        const std::string& powerLimitText, const std::string& rotationText) {
    try {
        if (outputName == OUTPUT_FADECANDY) {
            return makeFadecandyOutput();
        }
        if (outputName == OUTPUT_WS281X) {
            return makeWs281xOutput(ledType, powerLimitText, rotationText);
        }
        std::cerr << "pixelserver: unknown output '" << outputName << "'\n";
    } catch (const std::exception& outputError) {
        std::cerr << "pixelserver: " << outputError.what() << "\n";
    }
    return nullptr;
}

}  // namespace

int main(int argumentCount, char** argumentValues) {
    if (argumentCount < 3) {
        std::cerr << "Usage: pixelserver <fadecandy|ws281x> <ledtype> [powerLimit] [rotation]\n";
        return 1;
    }
    const std::string outputName = argumentValues[1];
    const std::string ledType = argumentValues[2];
    const std::string powerLimitText = argumentOrEmpty(argumentCount, argumentValues, 3);
    const std::string rotationText = argumentOrEmpty(argumentCount, argumentValues, 4);

    opcutils::installSignalHandlers();

    const LedLayout layout(ledType);
    if (layout.getPixels().empty() == true) {
        std::cerr << "pixelserver: LED type '" << ledType << "' has no LEDs\n";
        return 1;
    }
    if (layout.getFrameBytes() > opcutils::OPC_MAX_PAYLOAD) {
        std::cerr << "pixelserver: LED type '" << ledType << "' has more LEDs than one frame can hold\n";
        return 1;
    }

    std::unique_ptr<PixelOutput> pixelOutput = makeOutput(outputName, ledType, powerLimitText, rotationText);
    if (pixelOutput == nullptr) {
        return 1;
    }

    PixelLevels levels;
    levels.brightness.store(pixelOutput->initialBrightness());
    FrameStore frameStore;

    // Everything that needs root is done: the hardware is set up, and the port
    // is above 1024. The effects run with www-data's rights, as they did when
    // the node API started them.
    if (geteuid() == 0) {
        opcutils::dropProcessPrivileges(SERVICE_USER);
    }

    int exitCode = 0;
    {
        EffectRunner effectRunner(layout, frameStore, levels, VIDEO_DIRECTORY);
        ControlServer controlServer(effectRunner, levels);
        bool isListening = controlServer.listenOn(CONTROL_PORT);
        if (isListening == false) {
            std::cerr << "pixelserver: cannot listen on port " << CONTROL_PORT << "\n";
            exitCode = 1;
        } else {
            std::cerr << "pixelserver: " << outputName << " output, " << ledType << ", "
                      << layout.getPixels().size() << " LEDs, control on port " << CONTROL_PORT << "\n";
            std::thread outputThread(
                [&pixelOutput, &frameStore, &levels] { pixelOutput->run(frameStore, levels); });

            controlServer.serve();

            opcutils::isRunning.store(false);
            outputThread.join();
        }
        // The runner's destructor stops the effect here.
    }
    // A WS2812 output turns the LEDs off and releases the hardware here.
    pixelOutput.reset();
    return exitCode;
}
