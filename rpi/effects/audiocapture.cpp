// audiocapture.cpp — microphone input for the audio effects (see audiocapture.h)

#include "audiocapture.h"

#include <algorithm>
#include <cerrno>
#include <chrono>
#include <cstdlib>
#include <iostream>

#include <poll.h>
#include <sys/eventfd.h>
#include <unistd.h>

namespace {

// The most poll descriptors a capture device is expected to have; a device
// with more is waited for with snd_pcm_wait() instead, and cannot be stopped
// mid-wait.
constexpr int MAX_DEVICE_DESCRIPTORS = 8;

// How a wait for samples ended.
enum class SampleWait {
    READY,      // samples can be read
    TIMED_OUT,  // none came within AUDIO_WAIT_TIMEOUT_MILLISECONDS
    STOPPED,    // the stop descriptor turned readable
    FAILED,     // the device reported an error (an overrun, a suspend)
};

// The error a device in a failed state reports, as snd_pcm_wait() gives it:
// -EPIPE after an overrun, -ESTRPIPE while suspended, -ENODEV once unplugged.
int failureCodeForState(snd_pcm_t* audioDeviceHandle) {
    const snd_pcm_state_t deviceState = snd_pcm_state(audioDeviceHandle);
    if (deviceState == SND_PCM_STATE_XRUN) {
        return -EPIPE;
    }
    if (deviceState == SND_PCM_STATE_SUSPENDED) {
        return -ESTRPIPE;
    }
    if (deviceState == SND_PCM_STATE_DISCONNECTED) {
        return -ENODEV;
    }
    return -EIO;
}

// The milliseconds left until `deadline`, 0 once it has passed.
int millisecondsUntil(std::chrono::steady_clock::time_point deadline) {
    const auto timeLeft = deadline - std::chrono::steady_clock::now();
    const long long millisecondsLeft = std::chrono::duration_cast<std::chrono::milliseconds>(timeLeft).count();
    return static_cast<int>(std::max(0LL, millisecondsLeft));
}

// Waits up to AUDIO_WAIT_TIMEOUT_MILLISECONDS for the device to have samples,
// or for `stopDescriptor` (-1 for none) to turn readable. A failure's code is
// left in `failureCode`.
SampleWait waitForSamples(snd_pcm_t* audioDeviceHandle, int stopDescriptor, int& failureCode) {
    const int deviceDescriptorCount = snd_pcm_poll_descriptors_count(audioDeviceHandle);
    if (deviceDescriptorCount <= 0 || deviceDescriptorCount > MAX_DEVICE_DESCRIPTORS) {
        const int waitResult = snd_pcm_wait(audioDeviceHandle, AUDIO_WAIT_TIMEOUT_MILLISECONDS);
        if (waitResult > 0) {
            return SampleWait::READY;
        }
        if (waitResult == 0) {
            return SampleWait::TIMED_OUT;
        }
        failureCode = waitResult;
        return SampleWait::FAILED;
    }

    const auto giveUpTime =
        std::chrono::steady_clock::now() + std::chrono::milliseconds(AUDIO_WAIT_TIMEOUT_MILLISECONDS);
    pollfd watchedDescriptors[MAX_DEVICE_DESCRIPTORS + 1];
    while (true) {
        const int filledCount =
            snd_pcm_poll_descriptors(audioDeviceHandle, watchedDescriptors, static_cast<unsigned int>(deviceDescriptorCount));
        if (filledCount < 0) {
            failureCode = filledCount;
            return SampleWait::FAILED;
        }
        nfds_t watchedCount = static_cast<nfds_t>(filledCount);
        const bool hasStopDescriptor = (stopDescriptor >= 0);
        if (hasStopDescriptor == true) {
            watchedDescriptors[filledCount].fd = stopDescriptor;
            watchedDescriptors[filledCount].events = POLLIN;
            watchedDescriptors[filledCount].revents = 0;
            watchedCount = watchedCount + 1;
        }

        const int readyCount = poll(watchedDescriptors, watchedCount, millisecondsUntil(giveUpTime));
        if (readyCount < 0 && errno != EINTR) {
            failureCode = -errno;
            return SampleWait::FAILED;
        }
        if (hasStopDescriptor == true && (watchedDescriptors[filledCount].revents & POLLIN) != 0) {
            return SampleWait::STOPPED;
        }
        if (readyCount > 0) {
            unsigned short deviceEvents = 0;
            const int eventsResult = snd_pcm_poll_descriptors_revents(
                audioDeviceHandle, watchedDescriptors, static_cast<unsigned int>(filledCount), &deviceEvents);
            if (eventsResult < 0) {
                failureCode = eventsResult;
                return SampleWait::FAILED;
            }
            if ((deviceEvents & POLLERR) != 0) {
                failureCode = failureCodeForState(audioDeviceHandle);
                return SampleWait::FAILED;
            }
            if ((deviceEvents & POLLIN) != 0) {
                return SampleWait::READY;
            }
        }
        // Woken for nothing, or interrupted: wait again for the time left.
        if (millisecondsUntil(giveUpTime) == 0) {
            return SampleWait::TIMED_OUT;
        }
    }
}

// Reads the samples the device already holds, at most `maxFrames`, into
// `samples`, so the read never blocks. The frames read, or a negative error.
snd_pcm_sframes_t readAvailableSamples(snd_pcm_t* audioDeviceHandle, int16_t* samples, snd_pcm_uframes_t maxFrames) {
    const snd_pcm_sframes_t availableFrames = snd_pcm_avail_update(audioDeviceHandle);
    if (availableFrames < 0) {
        return availableFrames;
    }
    const snd_pcm_uframes_t framesToRead = std::min(static_cast<snd_pcm_uframes_t>(availableFrames), maxFrames);
    if (framesToRead == 0) {
        return 0;
    }
    return snd_pcm_readi(audioDeviceHandle, samples, framesToRead);
}

// Brings the device back after a failed read (an overrun, or a suspend).
// recover() leaves the stream prepared, not running, so it is started again.
// False when the device could not be recovered.
bool recoverDevice(snd_pcm_t* audioDeviceHandle, int failureCode) {
    const int silentRecovery = 1;
    int recoverResult = snd_pcm_recover(audioDeviceHandle, failureCode, silentRecovery);
    if (recoverResult < 0) {
        return false;
    }
    snd_pcm_start(audioDeviceHandle);
    return true;
}

}  // namespace

snd_pcm_t* openCaptureDevice(const char* deviceName, unsigned int latencyMicroseconds,
                             std::string& failureReason) {
    snd_pcm_t* audioDeviceHandle = nullptr;
    int openResult = snd_pcm_open(&audioDeviceHandle, deviceName, SND_PCM_STREAM_CAPTURE, 0);
    if (openResult < 0) {
        failureReason = std::string("audio device unavailable (") + snd_strerror(openResult) + ")";
        return nullptr;
    }

    const unsigned int monoChannels = 1;
    const int allowResampling = 1;
    int parameterResult = snd_pcm_set_params(audioDeviceHandle, SND_PCM_FORMAT_S16_LE,
                                             SND_PCM_ACCESS_RW_INTERLEAVED, monoChannels,
                                             AUDIO_SAMPLE_RATE, allowResampling, latencyMicroseconds);
    if (parameterResult < 0) {
        failureReason = std::string("could not configure capture device (") + snd_strerror(parameterResult) + ")";
        snd_pcm_close(audioDeviceHandle);
        return nullptr;
    }

    // The stream stays blocking (a non-blocking capture stream can sit in
    // PREPARED returning EAGAIN forever without ever starting, which produces
    // silence with no error at all) and is started here rather than by the
    // first read, so each wait has a running stream to wait on. Reads ask only
    // for the samples already there, so they do not block anyway.
    int prepareResult = snd_pcm_prepare(audioDeviceHandle);
    if (prepareResult < 0) {
        failureReason = std::string("could not prepare capture device (") + snd_strerror(prepareResult) + ")";
        snd_pcm_close(audioDeviceHandle);
        return nullptr;
    }
    int startResult = snd_pcm_start(audioDeviceHandle);
    if (startResult < 0) {
        failureReason = std::string("could not start capture stream (") + snd_strerror(startResult) + ")";
        snd_pcm_close(audioDeviceHandle);
        return nullptr;
    }
    return audioDeviceHandle;
}

// ---------------------------------------------------------------------------
// BlockingAudioReader
// ---------------------------------------------------------------------------

BlockingAudioReader::BlockingAudioReader(unsigned int latencyMicroseconds) {
    std::string failureReason;
    audioDeviceHandle = openCaptureDevice("default", latencyMicroseconds, failureReason);
    if (audioDeviceHandle == nullptr) {
        std::cerr << "oscope: " << failureReason << ", running silently (flatline)\n";
    }
}

BlockingAudioReader::~BlockingAudioReader() {
    if (audioDeviceHandle != nullptr) {
        snd_pcm_close(audioDeviceHandle);
    }
}

void BlockingAudioReader::readBlock(std::vector<int16_t>& samples, int stopDescriptor) {
    if (audioDeviceHandle == nullptr) {
        std::fill(samples.begin(), samples.end(), 0);
        return;
    }

    size_t framesFilled = 0;
    while (framesFilled < samples.size()) {
        int failureCode = 0;
        const SampleWait waitOutcome = waitForSamples(audioDeviceHandle, stopDescriptor, failureCode);
        if (waitOutcome == SampleWait::STOPPED || waitOutcome == SampleWait::TIMED_OUT) {
            return;
        }
        if (waitOutcome == SampleWait::FAILED) {
            recoverDevice(audioDeviceHandle, failureCode);
            return;
        }
        const size_t framesWanted = samples.size() - framesFilled;
        const snd_pcm_sframes_t framesRead =
            readAvailableSamples(audioDeviceHandle, samples.data() + framesFilled, framesWanted);
        if (framesRead < 0) {
            recoverDevice(audioDeviceHandle, static_cast<int>(framesRead));
            return;
        }
        framesFilled = framesFilled + static_cast<size_t>(framesRead);
    }
}

// ---------------------------------------------------------------------------
// AudioCapture
// ---------------------------------------------------------------------------

bool AudioCapture::startCapture(const char* deviceName, int blockSize, unsigned int latencyMicroseconds) {
    blockSizeFrames = blockSize;
    latestAudioBlock.assign(blockSizeFrames, 0);

    std::string failureReason;
    audioDeviceHandle = openCaptureDevice(deviceName, latencyMicroseconds, failureReason);
    if (audioDeviceHandle == nullptr) {
        std::cerr << "spectro: " << failureReason << ", running silently; the starfield will still scroll\n";
        return false;
    }

    // Without it the thread still stops, after its current wait.
    stopEventDescriptor = eventfd(0, EFD_NONBLOCK | EFD_CLOEXEC);
    captureThreadRunning.store(true);
    captureThread = std::thread(&AudioCapture::captureLoop, this);
    return true;
}

void AudioCapture::stopCapture() {
    captureThreadRunning.store(false);
    if (stopEventDescriptor >= 0) {
        const uint64_t stopCount = 1;
        ssize_t writtenBytes = write(stopEventDescriptor, &stopCount, sizeof(stopCount));
        (void)writtenBytes;
    }
    if (captureThread.joinable()) {
        captureThread.join();
    }
    if (stopEventDescriptor >= 0) {
        close(stopEventDescriptor);
        stopEventDescriptor = -1;
    }
    if (audioDeviceHandle != nullptr) {
        snd_pcm_close(audioDeviceHandle);
        audioDeviceHandle = nullptr;
    }
}

bool AudioCapture::fetchFreshBlock(std::vector<int16_t>& destinationBuffer) {
    std::lock_guard<std::mutex> lock(latestBlockMutex);
    if (latestBlockIsFresh == false) {
        return false;
    }
    destinationBuffer = latestAudioBlock;
    latestBlockIsFresh = false;
    return true;
}

void AudioCapture::captureLoop() {
    std::vector<int16_t> workingBuffer(blockSizeFrames, 0);

    while (captureThreadRunning.load()) {
        int framesFilled = 0;
        bool blockIsComplete = true;

        while (framesFilled < blockSizeFrames && captureThreadRunning.load()) {
            int failureCode = 0;
            const SampleWait waitOutcome = waitForSamples(audioDeviceHandle, stopEventDescriptor, failureCode);
            if (waitOutcome == SampleWait::TIMED_OUT || waitOutcome == SampleWait::STOPPED) {
                // Nothing in time, or the stop: look at the running flag again.
                continue;
            }

            snd_pcm_sframes_t framesRead = failureCode;
            if (waitOutcome == SampleWait::READY) {
                const int framesWanted = blockSizeFrames - framesFilled;
                framesRead = readAvailableSamples(audioDeviceHandle, workingBuffer.data() + framesFilled,
                                                  static_cast<snd_pcm_uframes_t>(framesWanted));
            }

            if (framesRead < 0) {
                // A block cut by an overrun is dropped rather than analysed, as it
                // would feed stale samples into the FFT.
                ++recoveryCount;
                bool isRecovered = recoverDevice(audioDeviceHandle, static_cast<int>(framesRead));
                if (isRecovered == false) {
                    std::this_thread::sleep_for(std::chrono::milliseconds(100));
                }
                blockIsComplete = false;
                break;
            }
            framesFilled = framesFilled + static_cast<int>(framesRead);
        }

        if (blockIsComplete == true && framesFilled == blockSizeFrames) {
            int peakSampleLevel = 0;
            for (int sampleIndex = 0; sampleIndex < blockSizeFrames; ++sampleIndex) {
                int sampleMagnitude = std::abs(static_cast<int>(workingBuffer[sampleIndex]));
                peakSampleLevel = std::max(peakSampleLevel, sampleMagnitude);
            }
            lastPeakSampleLevel.store(peakSampleLevel);
            ++blocksCaptured;

            std::lock_guard<std::mutex> lock(latestBlockMutex);
            latestAudioBlock.swap(workingBuffer);
            latestBlockIsFresh = true;
        }
    }
}
