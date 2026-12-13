#include "ledlayout.h"
#include "opcclient.h"

#include <iostream>
#include <sstream>
#include <iomanip>
#include <vector>
#include <string>
#include <cstdlib>
#include <opencv2/core.hpp>
#include <opencv2/videoio.hpp>
#include <cmath>
#include <chrono>
#include <thread>
#include <signal.h>
#include <algorithm>
#include <mutex>
#include <condition_variable>
#include <atomic>
#include <filesystem>
#include <system_error>
#include <sys/time.h>

// Native POSIX network headers
#include <sys/socket.h>
#include <netinet/in.h>
#include <unistd.h>
#include <arpa/inet.h>

constexpr const char* OpcServerIpAddress = "127.0.0.1";
constexpr int OpcServerPortNumber = 7890;
constexpr int HttpServerPortNumber = 7860;
const std::string ApprovedVideoDirectory = "/opt/rpi/effects/videos/"; 

// Faster videos are thinned to this rate to prevent overwhelming the OPC server
constexpr double MaximumOutputFramesPerSecond = 60.0;
// Output frames the player will skip at once to catch up before it gives up and resyncs
constexpr int MaximumCatchUpFrames = 8;
// Each LED averages up to this many video samples across and down its cell
constexpr int MaximumTapsPerAxis = 8;
// Ceiling on the samples read per frame over all LEDs together
constexpr size_t MaximumTapsPerFrame = 32768;
// A control client that connects and then says nothing is dropped after this long
constexpr int HttpClientTimeoutSeconds = 2;
// A video whose end cuts to a different scene than its start fades from one to the
// other over this long each time it loops (0 turns the crossfade off)
constexpr double LoopCrossfadeSeconds = 2.0;
// The jump from the last frame back to the first is a cut when it changes the LEDs
// more than this percentage of the video's own frame-to-frame changes do
constexpr int SeamCutPercentile = 95;
// The largest frame-to-frame change, measured in quarter levels per colour channel
constexpr unsigned int MaximumFrameChange = 255 * 4;

// Global execution state changed to std::atomic to eliminate race conditions across threads
std::atomic<bool> isGlobalApplicationRunning{true};

/**
 * @brief System signal handler to cleanly shut down the application.
 * * This function is triggered by OS signals (like SIGINT/Ctrl+C). It sets the 
 * global atomic flag to false, which instructs all running loops and threads 
 * to terminate safely.
 * * @param signalCode The integer code of the received OS signal.
 */
void systemSignalHandler(int signalCode) {
    isGlobalApplicationRunning = false;
}

/**
 * @brief Queues the LED frames decoded ahead of the display, and fades the end of a
 * looping video into its start.
 * * Frames wait here up to one crossfade ahead of the LEDs, so when the file ends its
 * last frames have not been shown yet. The first pass keeps a copy of its opening
 * frames and counts how large each frame-to-frame change is. At its end, a seam that
 * changes the LEDs more than SeamCutPercentile of those changes do is a cut: at every
 * seam the queued last frames are mixed into the opening frames, and the next pass
 * starts after the frames they were mixed with. A video that already loops smoothly
 * plays as it is.
 * * Example, a 3-frame crossfade of a 10-frame video: 0 1 2 3 4 5 6, then 7, 8 and 9
 * mixed 1/4, 2/4 and 3/4 of the way to 0, 1 and 2, then 3 4 5 6 and so on.
 * * Usage: reset() for each video; write a frame into nextFrameSlot() and queue it
 * with commitFrame() while isFull() is false; show oldestFrame() and dropOldestFrame();
 * call finishPass() when the file ends, then skip the opening frames it returns.
 */
class LoopCrossfadeQueue {
private:
    size_t frameByteLength{0};
    // The most frames one seam may mix
    int crossfadeFrameLimit{0};

    // Ring of queued frames, the oldest at firstQueuedSlot
    std::vector<uint8_t> queuedFrameBytes;
    int slotCount{1};
    int firstQueuedSlot{0};
    int queuedFrameCount{0};

    // The video's opening frames, kept from the first pass
    std::vector<uint8_t> openingFrameBytes;
    int openingFrameCount{0};

    // The first pass's newest frame, and how many of its frame-to-frame changes
    // had each size (indexed by the change in quarter levels)
    std::vector<uint8_t> previousFrameBytes;
    bool hasPreviousFrame{false};
    std::vector<unsigned int> frameChangeCounts;

    bool isFirstPass{true};
    int framesQueuedThisPass{0};
    // Frames each seam mixes, chosen when the first pass ends
    int seamCrossfadeFrames{0};

    /**
     * @brief Points at a queued frame, counted from the oldest.
     * * @param queuePosition 0 for the frame shown next; queuedFrameCount for the free
     * slot after the newest.
     */
    uint8_t* queuedFrame(int queuePosition) {
        int slotIndex = (firstQueuedSlot + queuePosition) % slotCount;
        size_t slotByteOffset = static_cast<size_t>(slotIndex) * frameByteLength;
        return queuedFrameBytes.data() + slotByteOffset;
    }

    /**
     * @brief Points at one of the opening frames kept from the first pass.
     * * @param frameIndex 0 for the video's first frame.
     */
    const uint8_t* openingFrame(int frameIndex) const {
        size_t frameByteOffset = static_cast<size_t>(frameIndex) * frameByteLength;
        return openingFrameBytes.data() + frameByteOffset;
    }

    /**
     * @brief Measures how much the LEDs change from one frame to another.
     * * @return unsigned int The mean change per colour channel in quarter levels, from 0
     * to MaximumFrameChange: a frame 2 levels brighter on every channel gives 8.
     */
    unsigned int measureFrameChange(const uint8_t* firstFrame, const uint8_t* secondFrame) const {
        unsigned long long totalChange = 0;
        for (size_t byteIndex = 0; byteIndex < frameByteLength; ++byteIndex) {
            int channelDifference = static_cast<int>(firstFrame[byteIndex]) - static_cast<int>(secondFrame[byteIndex]);
            totalChange += static_cast<unsigned long long>(std::abs(channelDifference));
        }
        unsigned long long totalChangeInQuarterLevels = totalChange * 4;
        unsigned long long meanChange = totalChangeInQuarterLevels / frameByteLength;
        return static_cast<unsigned int>(meanChange);
    }

    /**
     * @brief Finds the size that a percentage of the first pass's frame-to-frame changes
     * stay within.
     * * @param percentile 95 gives the size only 5% of the changes are larger than.
     * @return unsigned int A change in quarter levels, 0 when none was measured.
     */
    unsigned int frameChangePercentile(int percentile) const {
        unsigned long long measuredChangeCount = 0;
        for (unsigned int changeCount : frameChangeCounts) {
            measuredChangeCount += changeCount;
        }

        // Rounded up, so a short video's largest changes are not ignored
        unsigned long long scaledChangeCount = measuredChangeCount * percentile;
        unsigned long long changesWithinPercentile = (scaledChangeCount + 99) / 100;

        unsigned long long changesCounted = 0;
        for (unsigned int changeSize = 0; changeSize < frameChangeCounts.size(); ++changeSize) {
            changesCounted += frameChangeCounts[changeSize];
            if (changesCounted > 0 && changesCounted >= changesWithinPercentile) {
                return changeSize;
            }
        }
        return 0;
    }

    /**
     * @brief Decides at the end of the first pass how many frames each seam mixes, and
     * logs the decision with the two changes it compared.
     * * @param videoName Names the video in the log line.
     * @return int 0 when the video already loops smoothly.
     */
    int chooseSeamCrossfadeFrames(const std::string& videoName) const {
        // Half the pass at most, so the mixed end never reaches the opening frames it is mixed with
        int halfOfFirstPass = framesQueuedThisPass / 2;
        int longestCrossfade = std::min(crossfadeFrameLimit, halfOfFirstPass);
        if (longestCrossfade < 1) {
            return 0;
        }

        unsigned int seamChange = measureFrameChange(previousFrameBytes.data(), openingFrame(0));
        unsigned int usualChange = frameChangePercentile(SeamCutPercentile);
        float seamChangeLevels = seamChange / 4.0f;
        float usualChangeLevels = usualChange / 4.0f;

        std::ostringstream decisionMessage;
        decisionMessage << std::fixed << std::setprecision(2) << videoName
                        << ": loop seam changes " << seamChangeLevels << " levels, "
                        << SeamCutPercentile << "% of frames up to " << usualChangeLevels;

        if (seamChange <= usualChange) {
            std::cout << decisionMessage.str() << ", loops as it is." << std::endl;
            return 0;
        }
        std::cout << decisionMessage.str() << ", crossfading " << longestCrossfade << " frames." << std::endl;
        return longestCrossfade;
    }

public:
    /**
     * @brief Empties the queue for a new video.
     * * @param frameBytes Bytes in one LED frame.
     * @param crossfadeFrames The most frames a seam may mix; the queue holds one more. 0
     * turns the crossfade off, and each frame is then shown as soon as it is decoded.
     */
    void reset(size_t frameBytes, int crossfadeFrames) {
        frameByteLength = frameBytes;
        crossfadeFrameLimit = std::max(crossfadeFrames, 0);
        slotCount = crossfadeFrameLimit + 1;

        size_t queueByteLength = static_cast<size_t>(slotCount) * frameBytes;
        size_t openingByteLength = static_cast<size_t>(crossfadeFrameLimit) * frameBytes;
        queuedFrameBytes.assign(queueByteLength, 0);
        openingFrameBytes.assign(openingByteLength, 0);
        previousFrameBytes.assign(frameBytes, 0);
        frameChangeCounts.assign(MaximumFrameChange + 1, 0);

        firstQueuedSlot = 0;
        queuedFrameCount = 0;
        openingFrameCount = 0;
        hasPreviousFrame = false;
        isFirstPass = true;
        framesQueuedThisPass = 0;
        seamCrossfadeFrames = 0;
    }

    bool isEmpty() const {
        return queuedFrameCount == 0;
    }

    bool isFull() const {
        return queuedFrameCount == slotCount;
    }

    /**
     * @brief The slot the next decoded frame is written into. Only while isFull() is
     * false: a full queue has no free slot.
     */
    uint8_t* nextFrameSlot() {
        return queuedFrame(queuedFrameCount);
    }

    /**
     * @brief Queues the frame written into nextFrameSlot(). On the first pass it also
     * keeps the opening frames and counts the change from the frame before.
     */
    void commitFrame() {
        const uint8_t* committedFrame = nextFrameSlot();
        bool isCrossfadeEnabled = crossfadeFrameLimit > 0;

        if (isFirstPass == true && isCrossfadeEnabled == true) {
            if (openingFrameCount < crossfadeFrameLimit) {
                size_t openingByteOffset = static_cast<size_t>(openingFrameCount) * frameByteLength;
                std::copy(committedFrame, committedFrame + frameByteLength, openingFrameBytes.begin() + openingByteOffset);
                openingFrameCount += 1;
            }
            if (hasPreviousFrame == true) {
                unsigned int frameChange = measureFrameChange(previousFrameBytes.data(), committedFrame);
                frameChangeCounts[frameChange] += 1;
            }
            std::copy(committedFrame, committedFrame + frameByteLength, previousFrameBytes.begin());
            hasPreviousFrame = true;
        }

        queuedFrameCount += 1;
        framesQueuedThisPass += 1;
    }

    /**
     * @brief The frame shown next. Only while isEmpty() is false.
     */
    const uint8_t* oldestFrame() {
        return queuedFrame(0);
    }

    void dropOldestFrame() {
        firstQueuedSlot = (firstQueuedSlot + 1) % slotCount;
        queuedFrameCount -= 1;
    }

    /**
     * @brief Ends a pass through the video when the file ends: mixes the queued last
     * frames into the opening frames when the seam is a cut.
     * * @param videoName Names the video in the log line the first pass writes.
     * @return int How many opening frames the next pass skips, as they were shown mixed.
     */
    int finishPass(const std::string& videoName) {
        if (isFirstPass == true) {
            seamCrossfadeFrames = chooseSeamCrossfadeFrames(videoName);
            isFirstPass = false;
        }

        // Only this pass's frames, and only those still queued: a decoder slower than
        // the video leaves fewer than the whole crossfade waiting
        int mixedFrameCount = std::min({seamCrossfadeFrames, queuedFrameCount, framesQueuedThisPass});
        int firstMixedPosition = queuedFrameCount - mixedFrameCount;
        unsigned int weightTotal = static_cast<unsigned int>(mixedFrameCount) + 1;
        unsigned int roundingHalf = weightTotal / 2;

        for (int mixIndex = 0; mixIndex < mixedFrameCount; ++mixIndex) {
            uint8_t* endingFrame = queuedFrame(firstMixedPosition + mixIndex);
            const uint8_t* openingFrameToMix = openingFrame(mixIndex);

            // Each frame is mixed further toward the opening than the one before
            unsigned int openingWeight = static_cast<unsigned int>(mixIndex) + 1;
            unsigned int endingWeight = weightTotal - openingWeight;

            for (size_t byteIndex = 0; byteIndex < frameByteLength; ++byteIndex) {
                unsigned int weightedEnding = endingFrame[byteIndex] * endingWeight;
                unsigned int weightedOpening = openingFrameToMix[byteIndex] * openingWeight;
                unsigned int mixedSum = weightedEnding + weightedOpening + roundingHalf;
                endingFrame[byteIndex] = static_cast<uint8_t>(mixedSum / weightTotal);
            }
        }

        framesQueuedThisPass = 0;
        return mixedFrameCount;
    }
};

class VideoPlaybackEngine {
private:
    const LedLayout& configuredDisplayLayout;
    OPCClient networkPixelTransmitter;
    
    std::thread videoDecodingThread;
    std::mutex playbackStateMutex;
    std::condition_variable playbackStateConditionVariable;
    
    std::string currentVideoFilePath;
    
    // Protected strictly by playbackStateMutex to prevent race conditions
    bool isPlaybackActive{false};
    bool hasNewVideoRequest{false};

    /**
     * @brief Calculates the exact byte length required for the OPC payload buffer.
     * * This function iterates through the layout configuration to find the highest 
     * assigned LED index. Since each LED requires 3 bytes (Red, Green, Blue), 
     * it calculates the total required memory footprint.
     * * @param layoutPixels The LED list, copied once from the layout by the caller.
     * @return int The total number of bytes required.
     */
    int calculateRequiredPayloadByteLength(const std::vector<LedPixel>& layoutPixels) const {
        int maximumHardwarePixelIndex = 0;
        for (const auto& individualPixel : layoutPixels) {
            if (individualPixel.opcIndex > maximumHardwarePixelIndex) {
                maximumHardwarePixelIndex = individualPixel.opcIndex;
            }
        }
        
        int totalPayloadBytes = (maximumHardwarePixelIndex + 1) * 3;
        return totalPayloadBytes;
    }

    /**
     * @brief Closes the network connection to the OPC server.
     * * Disconnects the socket explicitly. By disconnecting instead of sending 
     * blank data, the physical LEDs will retain their last known state, 
     * and the server channel becomes available for other software.
     */
    void releaseOpcResource() {
        networkPixelTransmitter.disconnectFromServer(); 
        std::cout << "OPC Connection closed." << std::endl;
    }

    /**
     * @brief Builds the table of frame byte offsets each LED averages its colour from.
     * * Every LED covers a rectangle of the video (its cell). Reading one video pixel 
     * per LED makes the LEDs shimmer, because fine detail and compression noise land 
     * on the LED at random. Instead each LED averages a small grid of sample points 
     * (taps) spread evenly over its cell, which approximates an area filter without 
     * touching the rest of the frame.
     * * @param layoutPixels The LED list.
     * @param targetAspectRatio The display's width / height.
     * @param frameWidth Width of the decoded frame in pixels.
     * @param frameHeight Height of the decoded frame in pixels.
     * @param frameRowByteStep Bytes from one frame row to the next.
     * @param tapByteOffsets Receives tapsPerLed offsets for each LED, in LED order.
     * @return int The number of taps per LED.
     */
    int buildTapByteOffsets(const std::vector<LedPixel>& layoutPixels, float targetAspectRatio,
                            int frameWidth, int frameHeight, size_t frameRowByteStep,
                            std::vector<size_t>& tapByteOffsets) const {
        float nativeVideoAspectRatio = static_cast<float>(frameWidth) / static_cast<float>(frameHeight);
        int croppedRenderWidth = frameWidth;
        int croppedRenderHeight = frameHeight;
        int renderOffsetX = 0;
        int renderOffsetY = 0;

        if (nativeVideoAspectRatio > targetAspectRatio) {
            croppedRenderWidth = static_cast<int>(frameHeight * targetAspectRatio);
            croppedRenderWidth = std::clamp(croppedRenderWidth, 1, frameWidth);
            renderOffsetX = (frameWidth - croppedRenderWidth) / 2;
        } else {
            croppedRenderHeight = static_cast<int>(frameWidth / targetAspectRatio);
            croppedRenderHeight = std::clamp(croppedRenderHeight, 1, frameHeight);
            renderOffsetY = (frameHeight - croppedRenderHeight) / 2;
        }

        // The size of one LED's cell in video pixels
        int logicalColumns = std::max(configuredDisplayLayout.getLogicalWidth(), 1);
        int logicalRows = std::max(configuredDisplayLayout.getLogicalHeight(), 1);
        float cellWidth = std::max(static_cast<float>(croppedRenderWidth) / logicalColumns, 1.0f);
        float cellHeight = std::max(static_cast<float>(croppedRenderHeight) / logicalRows, 1.0f);

        // More taps than the cell has pixels would only read the same pixel twice
        int tapsAcross = std::clamp(static_cast<int>(cellWidth), 1, MaximumTapsPerAxis);
        int tapsDown = std::clamp(static_cast<int>(cellHeight), 1, MaximumTapsPerAxis);

        // Keep the work per frame bounded on displays with many LEDs
        while (layoutPixels.size() * tapsAcross * tapsDown > MaximumTapsPerFrame) {
            if (tapsAcross == 1 && tapsDown == 1) {
                break;
            } else if (tapsAcross >= tapsDown) {
                tapsAcross -= 1;
            } else {
                tapsDown -= 1;
            }
        }

        tapByteOffsets.clear();
        tapByteOffsets.reserve(layoutPixels.size() * tapsAcross * tapsDown);

        for (const auto& activePixel : layoutPixels) {
            // normX runs from 0 to 1 across the LED centres, so the cell's left edge
            // runs from the crop's left edge to one cell short of its right edge.
            float cellLeft = renderOffsetX + activePixel.normX * (croppedRenderWidth - cellWidth);
            float cellTop = renderOffsetY + activePixel.normY * (croppedRenderHeight - cellHeight);

            for (int tapRow = 0; tapRow < tapsDown; ++tapRow) {
                int sampledPixelY = static_cast<int>(cellTop + (tapRow + 0.5f) * cellHeight / tapsDown);
                sampledPixelY = std::clamp(sampledPixelY, 0, frameHeight - 1);

                for (int tapColumn = 0; tapColumn < tapsAcross; ++tapColumn) {
                    int sampledPixelX = static_cast<int>(cellLeft + (tapColumn + 0.5f) * cellWidth / tapsAcross);
                    sampledPixelX = std::clamp(sampledPixelX, 0, frameWidth - 1);

                    size_t byteOffset = static_cast<size_t>(sampledPixelY) * frameRowByteStep
                                      + static_cast<size_t>(sampledPixelX) * 3;
                    tapByteOffsets.push_back(byteOffset);
                }
            }
        }

        return tapsAcross * tapsDown;
    }

    /**
     * @brief The core worker thread responsible for decoding video and transmitting pixels.
     * * This function runs endlessly until the application shuts down. It waits for 
     * video requests, opens the stream via hardware acceleration, dynamically 
     * determines the frame rate, and maps video pixels to physical LED coordinates.
     * Frames are decoded up to one loop crossfade ahead of the LEDs (LoopCrossfadeQueue),
     * so a video whose end cuts to a different scene fades into its start as it loops.
     */
    void videoDecodingTask() {
        // getPixels() returns a copy of the whole LED list under a mutex, so it is
        // taken ONCE here and never called from the per-frame loops.
        const std::vector<LedPixel> layoutPixels = configuredDisplayLayout.getPixels();
        const float targetAspectRatio = configuredDisplayLayout.getTargetAspect();

        // Memory Optimization: Allocate buffers ONCE for the entire lifecycle of the thread
        // (the frame queue is sized again for each video's frame rate)
        const int requiredPayloadByteLength = calculateRequiredPayloadByteLength(layoutPixels);
        LoopCrossfadeQueue frameQueue;
        std::vector<size_t> tapByteOffsets;
        cv::Mat currentDecodedFrame;
        
        while (isGlobalApplicationRunning == true) {
            std::string activeFilePath;
            
            // Wait state: Pause thread entirely until a playback request comes in
            {
                std::unique_lock<std::mutex> lock(playbackStateMutex);
                playbackStateConditionVariable.wait(lock, [this] { 
                    if (hasNewVideoRequest == true) {
                        return true;
                    } else if (isGlobalApplicationRunning == false) {
                        return true;
                    } else {
                        return false;
                    }
                });
                
                if (isGlobalApplicationRunning == false) {
                    break;
                }
                
                activeFilePath = currentVideoFilePath;
                hasNewVideoRequest = false;
                isPlaybackActive = true;
            }

            cv::VideoCapture hardwareVideoCaptureStream(activeFilePath, cv::CAP_FFMPEG, {
                cv::CAP_PROP_HW_ACCELERATION, cv::VIDEO_ACCELERATION_ANY
            });

            bool isVideoStreamOpened = hardwareVideoCaptureStream.isOpened();
            if (isVideoStreamOpened == false) {
                std::cerr << "Error: Unable to open " << activeFilePath << std::endl;
                std::lock_guard<std::mutex> lock(playbackStateMutex);
                if (hasNewVideoRequest == false) {
                    isPlaybackActive = false;
                }
                continue;
            }

            // Dynamically calculate the frame rate based on the video file metadata
            double framesPerSecond = hardwareVideoCaptureStream.get(cv::CAP_PROP_FPS);
            
            // Fallback default if metadata is missing or corrupted (NaN fails both comparisons)
            if (!(framesPerSecond >= 1.0 && framesPerSecond <= 1000.0)) {
                framesPerSecond = 30.0;
            }
            
            // A video faster than the output cap keeps its real speed: only every
            // Nth frame is shown, and the frames between are decoded but not converted.
            int sourceFrameStride = static_cast<int>(std::ceil(framesPerSecond / MaximumOutputFramesPerSecond));
            if (sourceFrameStride < 1) {
                sourceFrameStride = 1;
            }
            
            long long frameDurationNanoseconds = static_cast<long long>(1000000000.0 * sourceFrameStride / framesPerSecond);
            const std::chrono::nanoseconds outputFrameDuration(frameDurationNanoseconds);

            // The loop's crossfade in shown frames, which is also how far the queue decodes ahead
            double outputFramesPerSecond = framesPerSecond / sourceFrameStride;
            double crossfadeFrameEstimate = LoopCrossfadeSeconds * outputFramesPerSecond;
            int crossfadeFrameLimit = static_cast<int>(std::lround(crossfadeFrameEstimate));
            frameQueue.reset(requiredPayloadByteLength, crossfadeFrameLimit);

            int lastCapturedFrameWidth = -1;
            int lastCapturedFrameHeight = -1;
            size_t lastCapturedFrameRowByteStep = 0;
            int tapsPerLed = 1;
            bool hasRewoundWithoutFrame = false;
            bool wasOpcServerConnected = false;
            bool hasSentFirstFrame = false;

            // Source frames to decode without showing before the next shown one: the
            // frames between two shown frames of a fast video, frames dropped to catch
            // up, and after a rewind the opening frames already shown mixed into the seam
            int sourceFramesToSkip = sourceFrameStride - 1;

            // The moment the next frame is due on the LEDs. It advances by exactly one
            // frame duration per frame, so decode time and wake-up latency do not
            // accumulate into the video running slow.
            auto nextFrameDeadline = std::chrono::steady_clock::now();

            // Inner Playback Loop
            while (isGlobalApplicationRunning == true) {
                // Decode ahead into the queue until it is full or the next frame is due.
                // Each round decodes one source frame, so the opening frames skipped after
                // a rewind are spread over the frame times the queue covers rather than
                // holding the LEDs on one frame. A round that starts just before the frame
                // is due may hold it up by one decode, which is what lets a decoder only a
                // little faster than the video still get ahead.
                bool hasPlaybackFailed = false;
                while (frameQueue.isFull() == false) {
                    if (frameQueue.isEmpty() == false) {
                        bool isFrameDue = std::chrono::steady_clock::now() >= nextFrameDeadline;
                        if (isFrameDue == true) {
                            break;
                        }
                    }

                    // grab() decodes a frame without the colour conversion and copy of read()
                    bool isFrameAvailable = false;
                    if (sourceFramesToSkip > 0) {
                        bool isFrameSkipped = hardwareVideoCaptureStream.grab();
                        if (isFrameSkipped == true) {
                            sourceFramesToSkip -= 1;
                            continue;
                        }
                    } else {
                        isFrameAvailable = hardwareVideoCaptureStream.read(currentDecodedFrame);
                        if (currentDecodedFrame.empty() == true) {
                            isFrameAvailable = false;
                        }
                    }

                    if (isFrameAvailable == false) {
                        // End of file: rewind for a seamless loop. A file that gives no frame
                        // straight after a rewind is unplayable, and retrying it would spin
                        // this thread at full CPU with no way to stop it.
                        bool isRewound = false;
                        if (hasRewoundWithoutFrame == false) {
                            isRewound = hardwareVideoCaptureStream.set(cv::CAP_PROP_POS_FRAMES, 0);
                        }
                        if (isRewound == false) {
                            std::cerr << "Error: No frames could be read from " << activeFilePath << std::endl;
                            hasPlaybackFailed = true;
                            break;
                        }
                        hasRewoundWithoutFrame = true;

                        // The queued last frames fade into the opening frames, so the next
                        // pass starts with the frame after the last one they were mixed with
                        int mixedOpeningFrames = frameQueue.finishPass(activeFilePath);
                        int mixedOpeningSourceFrames = mixedOpeningFrames * sourceFrameStride;
                        sourceFramesToSkip = mixedOpeningSourceFrames + sourceFrameStride - 1;
                        continue;
                    }
                    hasRewoundWithoutFrame = false;

                    if (currentDecodedFrame.type() != CV_8UC3) {
                        std::cerr << "Error: Unsupported pixel format in " << activeFilePath << std::endl;
                        hasPlaybackFailed = true;
                        break;
                    }

                    // Recalculate mapping offsets ONLY if resolution changes to save CPU cycles
                    size_t frameRowByteStep = currentDecodedFrame.step[0];
                    if (currentDecodedFrame.cols != lastCapturedFrameWidth
                        || currentDecodedFrame.rows != lastCapturedFrameHeight
                        || frameRowByteStep != lastCapturedFrameRowByteStep) {
                        tapsPerLed = buildTapByteOffsets(layoutPixels, targetAspectRatio,
                                                         currentDecodedFrame.cols, currentDecodedFrame.rows,
                                                         frameRowByteStep, tapByteOffsets);

                        lastCapturedFrameWidth = currentDecodedFrame.cols;
                        lastCapturedFrameHeight = currentDecodedFrame.rows;
                        lastCapturedFrameRowByteStep = frameRowByteStep;
                    }

                    // Average each LED's taps into the queue's free slot, rounding to the nearest level
                    uint8_t* framePayload = frameQueue.nextFrameSlot();
                    const uint8_t* rawOpenCvBufferData = currentDecodedFrame.data;
                    const size_t* nextTapByteOffset = tapByteOffsets.data();
                    const unsigned int roundingHalf = tapsPerLed / 2;

                    for (const auto& activePixel : layoutPixels) {
                        unsigned int blueSum = 0;
                        unsigned int greenSum = 0;
                        unsigned int redSum = 0;

                        for (int tapIndex = 0; tapIndex < tapsPerLed; ++tapIndex) {
                            const uint8_t* sourceBgrPixel = rawOpenCvBufferData + *nextTapByteOffset;
                            nextTapByteOffset += 1;
                            blueSum  += sourceBgrPixel[0];
                            greenSum += sourceBgrPixel[1];
                            redSum   += sourceBgrPixel[2];
                        }

                        int baseIndex = activePixel.opcIndex * 3;
                        framePayload[baseIndex]     = static_cast<uint8_t>((redSum + roundingHalf) / tapsPerLed);   // Red
                        framePayload[baseIndex + 1] = static_cast<uint8_t>((greenSum + roundingHalf) / tapsPerLed); // Green
                        framePayload[baseIndex + 2] = static_cast<uint8_t>((blueSum + roundingHalf) / tapsPerLed);  // Blue
                    }

                    frameQueue.commitFrame();
                    sourceFramesToSkip = sourceFrameStride - 1;
                }

                if (hasPlaybackFailed == true) {
                    break;
                }

                // The clock starts with the first frame, so opening the file does not count
                // as falling behind: frames dropped then would be missing from the opening
                // frames the seam fades into
                if (hasSentFirstFrame == false) {
                    nextFrameDeadline = std::chrono::steady_clock::now();
                    hasSentFirstFrame = true;
                }

                // This frame's time on the LEDs at the speed the website sets (the OPC
                // server sends it): longer slowed down, shorter sped up. Below real speed
                // the OPC server fades each frame into the next, so slow motion stays smooth.
                double playbackSpeedFactor = networkPixelTransmitter.getSpeedFactor();
                std::chrono::duration<double, std::nano> scaledDuration = outputFrameDuration / playbackSpeedFactor;
                std::chrono::nanoseconds scaledFrameDuration = std::chrono::duration_cast<std::chrono::nanoseconds>(scaledDuration);

                // When decoding has fallen behind, drop frames rather than play in slow motion
                auto currentTimestamp = std::chrono::steady_clock::now();
                if (currentTimestamp > nextFrameDeadline + scaledFrameDuration) {
                    long long outputFramesBehind = (currentTimestamp - nextFrameDeadline) / scaledFrameDuration;
                    if (outputFramesBehind > MaximumCatchUpFrames) {
                        // Too far behind to catch up by skipping: carry on from here
                        nextFrameDeadline = currentTimestamp;
                    } else {
                        sourceFramesToSkip += static_cast<int>(outputFramesBehind) * sourceFrameStride;
                        nextFrameDeadline += outputFramesBehind * scaledFrameDuration;
                    }
                }

                // Hold the frame until it is due, but allow immediate wake-up if playback state
                // changes. Checking here, straight before the send, also keeps a frame from
                // reaching the LEDs after a STOP that arrived while the file was opening.
                bool stateChangedInterrupt = false;
                {
                    std::unique_lock<std::mutex> lock(playbackStateMutex);
                    stateChangedInterrupt = playbackStateConditionVariable.wait_until(
                        lock, 
                        nextFrameDeadline, 
                        [this] { 
                            if (isPlaybackActive == false) {
                                return true;
                            } else if (hasNewVideoRequest == true) {
                                return true;
                            } else if (isGlobalApplicationRunning == false) {
                                return true;
                            } else {
                                return false;
                            }
                        }
                    );
                }

                if (stateChangedInterrupt == true) {
                    break; // Exit inner loop instantly on STOP or new video request
                }

                // A false return is not fatal: the client drops a frame when the server is
                // backed up and reconnects by itself, so playback carries on either way.
                networkPixelTransmitter.sendPixelPayload(0, frameQueue.oldestFrame(), requiredPayloadByteLength);
                frameQueue.dropOldestFrame();

                bool isOpcServerConnected = networkPixelTransmitter.isConnected();
                if (wasOpcServerConnected == true && isOpcServerConnected == false) {
                    std::cerr << "Lost connection to OPC Server, reconnecting." << std::endl;
                }
                wasOpcServerConnected = isOpcServerConnected;

                nextFrameDeadline += scaledFrameDuration;
            }

            // Proper memory cleanup for this specific video file
            hardwareVideoCaptureStream.release(); 
            currentDecodedFrame.release();        
            releaseOpcResource();

            // Playback that ended by itself (unplayable file) must not look active
            {
                std::lock_guard<std::mutex> lock(playbackStateMutex);
                if (hasNewVideoRequest == false) {
                    isPlaybackActive = false;
                }
            }
        }
    }

public:
    VideoPlaybackEngine(const LedLayout& layout) 
        : configuredDisplayLayout(layout), networkPixelTransmitter(OpcServerIpAddress, OpcServerPortNumber) {
        
        // The error_code overloads do not throw: the service user may not be allowed
        // to create the directory, and that must not abort the program at startup.
        std::error_code fileSystemError;
        bool directoryExists = std::filesystem::exists(ApprovedVideoDirectory, fileSystemError);
        if (directoryExists == false) {
            std::filesystem::create_directory(ApprovedVideoDirectory, fileSystemError);
        }
        
        videoDecodingThread = std::thread(&VideoPlaybackEngine::videoDecodingTask, this);
    }

    ~VideoPlaybackEngine() {
        {
            std::lock_guard<std::mutex> lock(playbackStateMutex);
            isPlaybackActive = false;
        }
        
        playbackStateConditionVariable.notify_all();
        
        bool threadIsJoinable = videoDecodingThread.joinable();
        if (threadIsJoinable == true) {
            videoDecodingThread.join();
        }
    }

    /**
     * @brief Queues a specific video file for playback.
     * * @param targetFilename The string name of the file to attempt to play.
     */
    void requestVideoPlayback(const std::string& targetFilename) {
        std::lock_guard<std::mutex> lock(playbackStateMutex);
        currentVideoFilePath = ApprovedVideoDirectory + targetFilename;
        hasNewVideoRequest = true;
        isPlaybackActive = true; 
        playbackStateConditionVariable.notify_one();
    }

    /**
     * @brief Signals the engine to halt the current video stream instantly.
     */
    void requestStopPlayback() {
        std::lock_guard<std::mutex> lock(playbackStateMutex);
        isPlaybackActive = false;
        hasNewVideoRequest = false; 
        playbackStateConditionVariable.notify_one(); 
    }
};

/**
 * @brief Evaluates a filename string against OWASP directory traversal vulnerabilities.
 * * @param filenameToValidate The requested filename from the HTTP query.
 * @return true If the string is safe and properly formatted.
 * @return false If the string contains illegal characters or paths.
 */
bool isValidSecureFilename(const std::string& filenameToValidate) {
    if (filenameToValidate.empty() == true) {
        return false;
    } else if (filenameToValidate.find("..") != std::string::npos) {
        return false;
    } else if (filenameToValidate.find('/') != std::string::npos) {
        return false;
    } else if (filenameToValidate.find('\\') != std::string::npos) {
        return false;
    } else {
        return true;
    }
}

/**
 * @brief Parses and routes incoming HTTP requests from the client socket.
 * * @param clientSocketDescriptor The file descriptor belonging to the connected client.
 * @param playbackService A reference to the engine that manages the decoding thread.
 */
void processIncomingHttpRequest(int clientSocketDescriptor, VideoPlaybackEngine& playbackService) {
    // Requests are served one at a time on the main thread, so a silent client
    // must not be able to hold the control API (and with it STOP) forever.
    timeval clientSocketTimeout;
    clientSocketTimeout.tv_sec = HttpClientTimeoutSeconds;
    clientSocketTimeout.tv_usec = 0;
    setsockopt(clientSocketDescriptor, SOL_SOCKET, SO_RCVTIMEO, &clientSocketTimeout, sizeof(clientSocketTimeout));
    setsockopt(clientSocketDescriptor, SOL_SOCKET, SO_SNDTIMEO, &clientSocketTimeout, sizeof(clientSocketTimeout));

    char requestBuffer[2048] = {0};
    ssize_t bytesRead = read(clientSocketDescriptor, requestBuffer, sizeof(requestBuffer) - 1);
    
    if (bytesRead <= 0) {
        close(clientSocketDescriptor);
        return;
    }

    std::string rawRequest(requestBuffer);
    std::string responseContent;
    int httpStatusCode = 200;

    size_t getPosition = rawRequest.find("GET ");
    size_t protocolPosition = rawRequest.find(" HTTP/");

    if (getPosition != std::string::npos) {
        if (protocolPosition != std::string::npos) {
            std::string requestPath = rawRequest.substr(getPosition + 4, protocolPosition - (getPosition + 4));
            std::string apiQueryKey = "/api?video=";
            
            if (requestPath.find(apiQueryKey) == 0) {
                std::string action = requestPath.substr(apiQueryKey.length());

                if (action == "stop") {
                    playbackService.requestStopPlayback();
                    responseContent = "{\"status\":\"success\", \"message\":\"Playback stopped, socket released.\"}";
                } else if (isValidSecureFilename(action) == false) {
                    httpStatusCode = 400; 
                    responseContent = "{\"status\":\"error\", \"message\":\"Invalid filename requested.\"}";
                } else {
                    // is_regular_file with an error_code never throws, and refuses a directory
                    std::error_code fileSystemError;
                    bool targetFileExists = std::filesystem::is_regular_file(ApprovedVideoDirectory + action, fileSystemError);
                    if (targetFileExists == false) {
                        httpStatusCode = 404; 
                        responseContent = "{\"status\":\"error\", \"message\":\"Target video file not found.\"}";
                    } else {
                        playbackService.requestVideoPlayback(action);
                        responseContent = "{\"status\":\"success\", \"message\":\"Playing: " + action + "\"}";
                    }
                }
            } else {
                httpStatusCode = 400;
                responseContent = "{\"status\":\"error\", \"message\":\"Invalid API endpoint.\"}";
            }
        } else {
            httpStatusCode = 400;
            responseContent = "{\"status\":\"error\", \"message\":\"Malformed HTTP request.\"}";
        }
    } else {
        httpStatusCode = 400;
        responseContent = "{\"status\":\"error\", \"message\":\"Malformed HTTP request.\"}";
    }

    std::string httpStatusText;
    if (httpStatusCode == 200) {
        httpStatusText = "OK";
    } else if (httpStatusCode == 400) {
        httpStatusText = "Bad Request";
    } else if (httpStatusCode == 404) {
        httpStatusText = "Not Found";
    } else {
        httpStatusText = "Unknown Error";
    }

    std::string httpHeaderResponse = "HTTP/1.1 ";
    httpHeaderResponse += std::to_string(httpStatusCode);
    httpHeaderResponse += " ";
    httpHeaderResponse += httpStatusText;
    httpHeaderResponse += "\r\n";
    httpHeaderResponse += "Content-Type: application/json\r\n";
    httpHeaderResponse += "Content-Length: ";
    httpHeaderResponse += std::to_string(responseContent.length());
    httpHeaderResponse += "\r\n";
    httpHeaderResponse += "Connection: close\r\n\r\n";

    send(clientSocketDescriptor, httpHeaderResponse.c_str(), httpHeaderResponse.length(), MSG_NOSIGNAL);
    send(clientSocketDescriptor, responseContent.c_str(), responseContent.length(), MSG_NOSIGNAL);
    close(clientSocketDescriptor);
}

/**
 * @brief Instantiates the TCP socket server and handles event polling loops.
 * * Uses standard POSIX sockets combined with a select() block to yield CPU time 
 * safely while remaining responsive to incoming requests and operating system 
 * shutdown signals.
 * * @param playbackService A reference to the engine that manages the decoding thread.
 * @return true If the service ran until shutdown.
 * @return false If the service could not be started.
 */
bool initializeNetworkService(VideoPlaybackEngine& playbackService) {
    int serverSocketFileDescriptor = socket(AF_INET, SOCK_STREAM, 0);
    if (serverSocketFileDescriptor < 0) {
        return false;
    }

    int socketReuseFlag = 1;
    setsockopt(serverSocketFileDescriptor, SOL_SOCKET, SO_REUSEADDR, &socketReuseFlag, sizeof(socketReuseFlag));

    sockaddr_in serverNetAddress;
    serverNetAddress.sin_family = AF_INET;
    // Loopback only: the one caller is ledparser.js on this same host
    serverNetAddress.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    serverNetAddress.sin_port = htons(HttpServerPortNumber);

    int bindingStatus = bind(serverSocketFileDescriptor, (struct sockaddr*)&serverNetAddress, sizeof(serverNetAddress));
    if (bindingStatus < 0) {
        std::cerr << "Failed to bind network service to port " << HttpServerPortNumber << std::endl;
        close(serverSocketFileDescriptor);
        return false;
    }
    
    int listeningStatus = listen(serverSocketFileDescriptor, 10);
    if (listeningStatus < 0) {
        std::cerr << "Failed to transition network service to listening mode." << std::endl;
        close(serverSocketFileDescriptor);
        return false;
    }

    std::cout << "Service active at http://localhost:" << HttpServerPortNumber << std::endl;

    while (isGlobalApplicationRunning == true) {
        fd_set readFdSet;
        FD_ZERO(&readFdSet);
        FD_SET(serverSocketFileDescriptor, &readFdSet);
        
        // Timeout configuration re-instantiated here because select() modifies it
        timeval selectionTimeout;
        selectionTimeout.tv_sec = 1;
        selectionTimeout.tv_usec = 0;

        int networkEventStatus = select(serverSocketFileDescriptor + 1, &readFdSet, NULL, NULL, &selectionTimeout);
        
        if (networkEventStatus > 0) {
            int clientConnectionSocket = accept(serverSocketFileDescriptor, NULL, NULL);
            if (clientConnectionSocket >= 0) {
                processIncomingHttpRequest(clientConnectionSocket, playbackService);
            }
        }
    }
    close(serverSocketFileDescriptor);
    return true;
}

int main(int argumentCount, char** argumentValues) {
    if (argumentCount < 2) {
        std::cout << "Usage: ./mp4toleds <mode>" << std::endl;
        return 1;
    }

    signal(SIGINT, systemSignalHandler);
    signal(SIGTERM, systemSignalHandler);

    LedLayout targetDisplayLayout;
    targetDisplayLayout.parseArgument(argumentValues[1]);

    if (targetDisplayLayout.getPixels().empty() == true) {
        std::cerr << "Error: Layout \"" << argumentValues[1] << "\" has no LEDs." << std::endl;
        return 1;
    }

    VideoPlaybackEngine playbackEngine(targetDisplayLayout);
    bool serviceRanUntilShutdown = initializeNetworkService(playbackEngine);

    // A non-zero exit lets systemd see a failed start (port already in use)
    if (serviceRanUntilShutdown == false) {
        return 1;
    }
    return 0;
}