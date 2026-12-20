// pixeloutput.cpp — the frame hand-over between the effect and the output
// (see pixeloutput.h)

#include "pixeloutput.h"

#include <cstring>

void FrameStore::publish(const uint8_t* frameBytes, size_t byteCount) {
    {
        std::lock_guard<std::mutex> lockGuard(frameMutex);
        if (latestFrame.size() != byteCount) {
            latestFrame.assign(byteCount, 0);
        }
        if (byteCount > 0) {
            std::memcpy(latestFrame.data(), frameBytes, byteCount);
        }
        sequence = sequence + 1;
    }
    frameArrived.notify_one();
}

bool FrameStore::takeIfNewer(uint32_t& seenSequence, std::vector<uint8_t>& frame) {
    std::lock_guard<std::mutex> lockGuard(frameMutex);
    if (sequence == seenSequence) {
        return false;
    }
    frame = latestFrame;
    seenSequence = sequence;
    return true;
}

bool FrameStore::waitForNewer(uint32_t& seenSequence, std::vector<uint8_t>& frame,
                              std::chrono::steady_clock::time_point deadline) {
    std::unique_lock<std::mutex> frameLock(frameMutex);
    const bool isNewer =
        frameArrived.wait_until(frameLock, deadline, [this, &seenSequence] { return sequence != seenSequence; });
    if (isNewer == false) {
        return false;
    }
    frame = latestFrame;
    seenSequence = sequence;
    return true;
}
