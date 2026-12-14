// audiocapture.cpp — microphone input for the audio effects (see audiocapture.h)

#include "audiocapture.h"

#include <algorithm>
#include <chrono>
#include <cstdlib>
#include <iostream>

namespace {

// Waits for the device to have samples to read. True when it has; false when
// the wait timed out or failed, with a failure's code in `waitResult`.
bool waitForSamples(snd_pcm_t* audioDeviceHandle, int& waitResult) {
    waitResult = snd_pcm_wait(audioDeviceHandle, AUDIO_WAIT_TIMEOUT_MILLISECONDS);
    bool hasSamples = (waitResult > 0);
    return hasSamples;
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

    // Reads stay blocking. A non-blocking capture stream can sit in PREPARED
    // returning EAGAIN forever without ever starting, which produces silence
    // with no error at all. It is started here rather than by the first read,
    // so the wait before each read has a running stream to wait on.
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

void BlockingAudioReader::readBlock(std::vector<int16_t>& samples) {
    if (audioDeviceHandle == nullptr) {
        std::fill(samples.begin(), samples.end(), 0);
        return;
    }

    int waitResult = 0;
    bool hasSamples = waitForSamples(audioDeviceHandle, waitResult);
    if (hasSamples == false) {
        if (waitResult < 0) {
            recoverDevice(audioDeviceHandle, waitResult);
        }
        return;
    }

    snd_pcm_uframes_t requestedFrames = samples.size();
    snd_pcm_sframes_t framesRead = snd_pcm_readi(audioDeviceHandle, samples.data(), requestedFrames);
    if (framesRead < 0) {
        recoverDevice(audioDeviceHandle, static_cast<int>(framesRead));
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

    captureThreadRunning.store(true);
    captureThread = std::thread(&AudioCapture::captureLoop, this);
    return true;
}

void AudioCapture::stopCapture() {
    captureThreadRunning.store(false);
    if (captureThread.joinable()) {
        captureThread.join();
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
            int waitResult = 0;
            bool hasSamples = waitForSamples(audioDeviceHandle, waitResult);
            if (hasSamples == false && waitResult == 0) {
                // Nothing in time: look at the running flag again, then keep waiting.
                continue;
            }

            snd_pcm_sframes_t framesRead = waitResult;
            if (hasSamples == true) {
                int framesWanted = blockSizeFrames - framesFilled;
                framesRead = snd_pcm_readi(audioDeviceHandle, workingBuffer.data() + framesFilled, framesWanted);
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
