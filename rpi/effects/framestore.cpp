// framestore.cpp — the frame hand-over between the effect and the output
// (see framestore.h)

#include "framestore.h"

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

void FrameStore::wakeOutput() {
    {
        std::lock_guard<std::mutex> lockGuard(frameMutex);
        isWakePending = true;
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

bool FrameStore::waitForNewer(uint32_t& seenSequence, std::vector<uint8_t>& frame, TimePoint deadline) {
    std::unique_lock<std::mutex> frameLock(frameMutex);
    auto isChanged = [this, &seenSequence] { return sequence != seenSequence || isWakePending == true; };
    // A plain wait with no deadline: the farthest time point overflows the
    // seconds of a 32-bit time_t.
    if (deadline == NO_DEADLINE) {
        frameArrived.wait(frameLock, isChanged);
    } else {
        frameArrived.wait_until(frameLock, deadline, isChanged);
    }
    isWakePending = false;
    if (sequence == seenSequence) {
        return false;
    }
    frame = latestFrame;
    seenSequence = sequence;
    return true;
}
