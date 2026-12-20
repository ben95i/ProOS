// audiocapture.h — microphone input for the audio effects (oscope, spectro)
//
// Both read the ALSA "default" capture device as signed 16-bit mono at
// 44.1 kHz. oscope reads one block per frame, on its own effect thread
// (BlockingAudioReader); spectro takes the newest block a capture thread of
// its own has read (AudioCapture), so its 23 ms reads never hold up a frame.
//
// A read waits in poll() on the device and on a stop descriptor, and reads only
// the samples already captured, so a stop is never held up by a read: not by
// one still filling its block, nor by a device that has gone quiet. A wait for
// the device gives up after AUDIO_WAIT_TIMEOUT_MILLISECONDS.

#pragma once

#include <alsa/asoundlib.h>

#include <atomic>
#include <cstdint>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

constexpr unsigned int AUDIO_SAMPLE_RATE = 44100;

// The longest one wait for the device lasts before giving up on that read.
constexpr int AUDIO_WAIT_TIMEOUT_MILLISECONDS = 250;

// Opens and starts the capture device: S16_LE, mono, AUDIO_SAMPLE_RATE, with
// `latencyMicroseconds` of buffering. Returns nullptr when it cannot, with the
// reason in `failureReason`:
//   std::string reason;
//   snd_pcm_t* handle = openCaptureDevice("default", 20000, reason);
snd_pcm_t* openCaptureDevice(const char* deviceName, unsigned int latencyMicroseconds,
                             std::string& failureReason);

// Reads one block of samples per call on the caller's thread (oscope).
//
//   BlockingAudioReader audioReader(20000);
//   audioReader.readBlock(samples, context.stopWakeDescriptor());
class BlockingAudioReader {
public:
    explicit BlockingAudioReader(unsigned int latencyMicroseconds);
    ~BlockingAudioReader();

    BlockingAudioReader(const BlockingAudioReader&) = delete;
    BlockingAudioReader& operator=(const BlockingAudioReader&) = delete;

    // Fills `samples` with the next samples.size() frames. With no device it
    // fills silence. A read that fails, finds no data in time, or is cut short
    // by `stopDescriptor` (-1 for none) turning readable, leaves the samples it
    // did not reach as they were.
    void readBlock(std::vector<int16_t>& samples, int stopDescriptor);

private:
    snd_pcm_t* audioDeviceHandle = nullptr;
};

// Reads blocks on a thread of its own and keeps the newest (spectro).
//
//   AudioCapture audioCapture;
//   audioCapture.startCapture("default", 1024, 100000);
//   if (audioCapture.fetchFreshBlock(samples)) { ... analyse ... }
class AudioCapture {
public:
    AudioCapture() = default;
    ~AudioCapture() { stopCapture(); }

    AudioCapture(const AudioCapture&) = delete;
    AudioCapture& operator=(const AudioCapture&) = delete;

    // Opens the device and starts the capture thread. False, running silently,
    // when the device cannot be opened.
    bool startCapture(const char* deviceName, int blockSize, unsigned int latencyMicroseconds);

    // Stops the capture thread, waking it from any wait, and closes the
    // device; safe to call twice.
    void stopCapture();

    // Diagnostics. blocksCaptured stuck at zero means the device is open but
    // delivering nothing; a nonzero peak level with flat bars would instead point
    // at the analysis or scaling.
    unsigned long getBlocksCaptured() const { return blocksCaptured.load(); }
    unsigned long getRecoveryCount() const { return recoveryCount.load(); }
    int getLastPeakSampleLevel() const { return lastPeakSampleLevel.load(); }

    // Copies out the most recent complete block. Returns false when nothing new
    // has arrived since the last call, so the caller can skip a redundant FFT.
    bool fetchFreshBlock(std::vector<int16_t>& destinationBuffer);

private:
    // The capture thread: reads blocks until stopCapture().
    void captureLoop();

    snd_pcm_t* audioDeviceHandle = nullptr;
    std::thread captureThread;
    std::atomic<bool> captureThreadRunning{false};
    std::atomic<unsigned long> blocksCaptured{0};
    std::atomic<unsigned long> recoveryCount{0};
    std::atomic<int> lastPeakSampleLevel{0};
    int blockSizeFrames = 0;
    // An eventfd stopCapture() writes, to wake the capture thread's wait.
    int stopEventDescriptor = -1;

    std::mutex latestBlockMutex;
    std::vector<int16_t> latestAudioBlock;
    bool latestBlockIsFresh = false;
};
