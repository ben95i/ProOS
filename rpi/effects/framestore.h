// framestore.h — what the effect, the control server and the output share
//
// The effect thread publishes each frame into the FrameStore and the output
// thread takes the newest. The brightness and the speed are PixelLevels, set by
// the control server and read by the output and the effects; a change of level,
// and the stop, wake the output through wakeOutput(), so an idle output sleeps
// until something changes rather than looking again and again.

#pragma once

#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstddef>
#include <cstdint>
#include <mutex>
#include <vector>

// The newest frame an effect showed, handed from the effect thread to the
// output thread. A frame is copied in and out under one short lock; the
// sequence says whether a newer one has come since the output last looked.
//
//   frameStore.publish(frame.data(), frame.size());          // effect thread
//   frameStore.wakeOutput();                                  // control thread, main
//   if (frameStore.takeIfNewer(seenSequence, frame)) { ... }  // output thread
//   if (frameStore.waitForNewer(seenSequence, frame, deadline)) { ... }
class FrameStore {
public:
    using TimePoint = std::chrono::steady_clock::time_point;

    // No deadline: waitForNewer() waits until a frame or a wake comes.
    static constexpr TimePoint NO_DEADLINE = TimePoint::max();

    // Keeps a copy of `byteCount` bytes as the newest frame, and wakes the output.
    void publish(const uint8_t* frameBytes, size_t byteCount);

    // Wakes the output's wait without a frame: a level changed, or the stop.
    void wakeOutput();

    // Copies the newest frame into `frame` (sized to it) when it is newer than
    // `seenSequence`, which it then moves on. False when nothing new has come.
    bool takeIfNewer(uint32_t& seenSequence, std::vector<uint8_t>& frame);

    // As takeIfNewer(), but first waits for a newer frame, a wakeOutput() or
    // `deadline` (NO_DEADLINE for none), so the output wakes the moment an
    // effect shows a frame. False when no newer frame came.
    bool waitForNewer(uint32_t& seenSequence, std::vector<uint8_t>& frame, TimePoint deadline);

private:
    std::mutex frameMutex;
    std::condition_variable frameArrived;
    std::vector<uint8_t> latestFrame;
    uint32_t sequence = 0;
    bool isWakePending = false;
};

// The brightness and the effect speed, each a level 0-255 the website sets.
struct PixelLevels {
    std::atomic<int> brightness{255};
    std::atomic<int> speed{255};
};
