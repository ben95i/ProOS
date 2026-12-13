#include "opcclient.h"
#include "ledlayout.h"
#include <chrono>
#include <cmath>
#include <thread>
#include <vector>
#include <iostream>
#include <algorithm>

constexpr const char* TARGET_SERVER_ADDRESS = "127.0.0.1";
constexpr int TARGET_SERVER_PORT = 7890;
constexpr int COLOR_CHANNELS_COUNT = 3;
// how long the dot rests on each LED at real speed
constexpr int CHASE_SLEEP_MILLISECONDS = 35;
// Frames go out at this rate between steps, as in textscroll, so a step lands
// on time whatever the speed and the OPC server sees a steady stream.
constexpr int CHASE_FRAMES_PER_SECOND = 60;

int main(int argc, char* argv[]) {
    // 1. Validate and Parse Layout Argument
    if (argc < 2) {
        std::cerr << "Usage: " << argv[0] << " <LAYOUT>\n"
                  << "Example: " << argv[0] << " 16x16grid" << std::endl;
        return 1;
    }

    LedLayout layout;
    try {
        layout.parseArgument(argv[1]);
    } catch (...) {
        std::cerr << "Error: Failed to parse layout argument: " << argv[1] << std::endl;
        return 1;
    }

    const int totalPixels = layout.getPixels().size();
    if (totalPixels == 0) {
        std::cerr << "Error: Layout resulted in 0 LEDs." << std::endl;
        return 1;
    }

    // 2. Initialize Client and Buffer
    // We size the buffer exactly to the layout to avoid server-side lag
    OPCClient networkDisplayClient(TARGET_SERVER_ADDRESS, TARGET_SERVER_PORT);
    std::vector<uint8_t> outgoingNetworkPayloadBuffer(totalPixels * COLOR_CHANNELS_COUNT, 0);

    std::cout << "Starting chase on " << totalPixels << " LEDs..." << std::endl;

    // 3. Chase Logic
    // The dot's LED is worked out from the effect clock, which runs at the
    // speed the website sets, so the chase slows down or speeds up with it.
    EffectClock effectClock(networkDisplayClient);
    const double stepSeconds = static_cast<double>(CHASE_SLEEP_MILLISECONDS) / 1000.0;
    const auto framePeriod = std::chrono::nanoseconds(1000000000LL / CHASE_FRAMES_PER_SECOND);
    auto nextFrameDeadline = std::chrono::steady_clock::now();

    while (true) {
        const double animationSeconds = effectClock.elapsedSeconds();
        const double completedSteps = std::floor(animationSeconds / stepSeconds);
        const long long stepCount = static_cast<long long>(completedSteps);
        const int activeLedIndex = static_cast<int>(stepCount % totalPixels);

        // Clear previous frame
        std::fill(outgoingNetworkPayloadBuffer.begin(), outgoingNetworkPayloadBuffer.end(), 0);

        // Set the current pixel to White (R+G+B)
        int baseVectorIndex = activeLedIndex * COLOR_CHANNELS_COUNT;
        outgoingNetworkPayloadBuffer[baseVectorIndex]     = 255; // Red
        outgoingNetworkPayloadBuffer[baseVectorIndex + 1] = 255; // Green
        outgoingNetworkPayloadBuffer[baseVectorIndex + 2] = 255; // Blue

        // Send the exact payload size expected by the server. A frame the client
        // dropped, or one it could not send, is followed by the next one anyway.
        networkDisplayClient.sendPixelPayload(0, outgoingNetworkPayloadBuffer.data(), outgoingNetworkPayloadBuffer.size());

        nextFrameDeadline += framePeriod;
        const auto rightNow = std::chrono::steady_clock::now();
        if (nextFrameDeadline < rightNow) nextFrameDeadline = rightNow;
        std::this_thread::sleep_until(nextFrameDeadline);
    }

    return 0;
}