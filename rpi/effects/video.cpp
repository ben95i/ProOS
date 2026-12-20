// video.cpp — plays a video file on the pixels in a loop
//
// Each LED averages the patch of the video its cell covers. Frames are decoded
// up to one loop crossfade ahead of the LEDs (LoopCrossfadeQueue), so a video
// whose end cuts to a different scene fades into its start as it loops. The
// website's speed stretches each frame's time on the LEDs (the frame's
// duration divided by the speed factor), and below real speed the output fades
// each frame into the next.

#include "effect.h"

#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstdint>
#include <iomanip>
#include <iostream>
#include <opencv2/core.hpp>
#include <opencv2/videoio.hpp>
#include <sstream>
#include <string>
#include <vector>

namespace {

// Faster videos are thinned to this rate to keep the output steady
constexpr double MaximumOutputFramesPerSecond = 60.0;
// Output frames the player will skip at once to catch up before it gives up and resyncs
constexpr int MaximumCatchUpFrames = 8;
// Each LED averages up to this many video samples across and down its cell
constexpr int MaximumTapsPerAxis = 8;
// Ceiling on the samples read per frame over all LEDs together
constexpr size_t MaximumTapsPerFrame = 32768;
// A video whose end cuts to a different scene than its start fades from one to the
// other over this long each time it loops (0 turns the crossfade off)
constexpr double LoopCrossfadeSeconds = 2.0;
// The jump from the last frame back to the first is a cut when it changes the LEDs
// more than this percentage of the video's own frame-to-frame changes do
constexpr int SeamCutPercentile = 95;
// The largest frame-to-frame change, measured in quarter levels per colour channel
constexpr unsigned int MaximumFrameChange = 255 * 4;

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

/**
 * @brief Plays one video file on the pixels in a loop, until told to stop or the
 * file proves unplayable.
 */
class VideoEffect : public Effect {
private:
    const std::vector<LedPixel>& layoutPixels;
    const float targetAspectRatio;
    const int layoutLogicalWidth;
    const int layoutLogicalHeight;
    const size_t requiredPayloadByteLength;
    const std::string activeFilePath;

    /**
     * @brief Builds the table of frame byte offsets each LED averages its colour from.
     * * Every LED covers a rectangle of the video (its cell). Reading one video pixel 
     * per LED makes the LEDs shimmer, because fine detail and compression noise land 
     * on the LED at random. Instead each LED averages a small grid of sample points 
     * (taps) spread evenly over its cell, which approximates an area filter without 
     * touching the rest of the frame.
     * * @param frameWidth Width of the decoded frame in pixels.
     * @param frameHeight Height of the decoded frame in pixels.
     * @param frameRowByteStep Bytes from one frame row to the next.
     * @param tapByteOffsets Receives tapsPerLed offsets for each LED, in LED order.
     * @return int The number of taps per LED.
     */
    int buildTapByteOffsets(int frameWidth, int frameHeight, size_t frameRowByteStep,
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
        int logicalColumns = std::max(layoutLogicalWidth, 1);
        int logicalRows = std::max(layoutLogicalHeight, 1);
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

public:
    VideoEffect(const LedLayout& layout, const std::string& videoPath)
        : layoutPixels(layout.getPixels()),
          targetAspectRatio(layout.getTargetAspect()),
          layoutLogicalWidth(layout.getLogicalWidth()),
          layoutLogicalHeight(layout.getLogicalHeight()),
          requiredPayloadByteLength(layout.getFrameBytes()),
          activeFilePath(videoPath) {}

    /**
     * @brief Opens the stream via hardware acceleration, works out its frame rate,
     * and maps video pixels to physical LED coordinates, frame after frame.
     */
    void run(EffectContext& context) override {
        LoopCrossfadeQueue frameQueue;
        std::vector<size_t> tapByteOffsets;
        cv::Mat currentDecodedFrame;

        cv::VideoCapture hardwareVideoCaptureStream(activeFilePath, cv::CAP_FFMPEG, {
            cv::CAP_PROP_HW_ACCELERATION, cv::VIDEO_ACCELERATION_ANY
        });

        bool isVideoStreamOpened = hardwareVideoCaptureStream.isOpened();
        if (isVideoStreamOpened == false) {
            std::cerr << "Error: Unable to open " << activeFilePath << std::endl;
            return;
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
        bool hasSentFirstFrame = false;

        // Source frames to decode without showing before the next shown one: the
        // frames between two shown frames of a fast video, frames dropped to catch
        // up, and after a rewind the opening frames already shown mixed into the seam
        int sourceFramesToSkip = sourceFrameStride - 1;

        // The moment the next frame is due on the LEDs. It advances by exactly one
        // frame duration per frame, so decode time and wake-up latency do not
        // accumulate into the video running slow.
        auto nextFrameDeadline = std::chrono::steady_clock::now();

        while (true) {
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
                    tapsPerLed = buildTapByteOffsets(currentDecodedFrame.cols, currentDecodedFrame.rows,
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

                    const size_t baseIndex = activePixel.frameByteOffset();
                    framePayload[baseIndex] = static_cast<uint8_t>((redSum + roundingHalf) / tapsPerLed);
                    framePayload[baseIndex + 1] = static_cast<uint8_t>((greenSum + roundingHalf) / tapsPerLed);
                    framePayload[baseIndex + 2] = static_cast<uint8_t>((blueSum + roundingHalf) / tapsPerLed);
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

            // This frame's time on the LEDs at the speed the website sets, longer
            // when slowed down. Below real speed the output fades each frame into
            // the next, so slow motion stays smooth.
            double playbackSpeedFactor = context.speedFactor();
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

            // Hold the frame until it is due; a stop ends playback at once.
            bool keepPlaying = context.sleepUntil(nextFrameDeadline);
            if (keepPlaying == false) {
                break;
            }

            context.showFrame(frameQueue.oldestFrame(), requiredPayloadByteLength);
            frameQueue.dropOldestFrame();

            nextFrameDeadline += scaledFrameDuration;
        }
    }
};

}  // namespace

std::unique_ptr<Effect> makeVideoEffect(const LedLayout& layout, const std::string& videoPath) {
    return std::make_unique<VideoEffect>(layout, videoPath);
}
