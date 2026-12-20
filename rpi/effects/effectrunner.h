// effectrunner.h — runs one effect at a time and keeps what the pixels show
//
// The control server calls it, one request at a time. Each effect runs on a
// thread of its own and is stopped, and its thread joined, before anything
// else is shown, so no frame of an old effect can follow a new picture. What
// the pixels show is answered by statusJson():
//
//   state "off"     stopped, or set to black
//         "active"  `effect` is running
//         "paused"  `effect` was running and its last frame is held (also an
//                   effect that ended on its own)
//         "color"   the solid colour `color` (RRGGBB) is set
//
//   EffectRunner effectRunner(layout, frameStore, levels, "/opt/rpi/effects/videos");
//   effectRunner.playEffect("maze", EffectArguments());   // -> "Binary Effect: maze"
//   effectRunner.showColor("FF8800");                     // -> "Set Color to #: FF8800"

#pragma once

#include <condition_variable>
#include <memory>
#include <mutex>
#include <string>
#include <thread>

#include "effect.h"
#include "ledlayout.h"
#include "framestore.h"

class EffectRunner {
public:
    EffectRunner(const LedLayout& layout, FrameStore& frameStore, const PixelLevels& levels,
                 const std::string& videoDirectory);
    ~EffectRunner();

    EffectRunner(const EffectRunner&) = delete;
    EffectRunner& operator=(const EffectRunner&) = delete;

    // Plays the video videos/<name>.mp4 when there is one, else the effect of
    // that name; answers as the website expects:
    //   play("fire", {})       -> {"status":"success", "message":"Playing: fire.mp4"}
    //   play("maze", {})       -> Binary Effect: maze
    //   play("nope", {})       -> invalid effect name!
    std::string play(const std::string& name, const EffectArguments& arguments);

    // Sets every LED to one colour: showColor("ff8800") -> "Set Color to #: ff8800".
    // Black turns the pixels off; text that is not RRGGBB only stops the effect.
    std::string showColor(const std::string& hexColor);

    // Stops the effect and holds its last frame: "paused".
    std::string pause();

    // Stops the effect and turns the pixels off: "stopped".
    std::string stop();

    // What the pixels show, with the levels:
    // {"effect":"maze","state":"active","color":null,"brightness":175,"speed":255}
    std::string statusJson() const;

private:
    // The context one effect runs in: its stop signal, and where its frames
    // and its speed come from.
    class RunContext : public EffectContext {
    public:
        RunContext(FrameStore& frameStore, const PixelLevels& levels);
        ~RunContext() override;

        RunContext(const RunContext&) = delete;
        RunContext& operator=(const RunContext&) = delete;

        void showFrame(const uint8_t* frameBytes, size_t byteCount) override;
        bool sleepUntil(SteadyClock::time_point wakeTime) override;
        bool stopRequested() const override;
        double speedFactor() const override;
        int stopWakeDescriptor() const override;

        // Tells the effect to stop, waking it from any wait.
        void requestStop();

    private:
        FrameStore& frameStore;
        const PixelLevels& levels;
        mutable std::mutex stopMutex;
        std::condition_variable stopSignal;
        bool isStopRequested = false;
        // An eventfd written once on the stop, so a poll() wakes as well.
        int stopEventDescriptor = -1;
    };

    // Starts `effect` on a thread of its own under `effectName`, after stopping
    // the one before.
    void startEffect(std::unique_ptr<Effect> effect, const std::string& effectName);

    // Tells the running effect to stop and waits for its thread; its last
    // frame stays shown. Does nothing when no effect runs.
    void stopEffect();

    // Runs on the effect thread: runs the effect, then marks the status paused
    // when it ended on its own while still the effect shown.
    void runEffect(Effect& effect, RunContext& context, unsigned long runNumber, const std::string& effectName);

    // Shows one colour on every LED of the layout: RRGGBB as 0xRRGGBB.
    void publishSolidColor(uint32_t rgbColor);

    // Sets what statusJson() answers.
    void recordStatus(const std::string& state, const std::string& effect, const std::string& color);

    // An active status becomes paused; any other stays as it is.
    void pauseActiveStatus();

    const LedLayout& layout;
    FrameStore& frameStore;
    const PixelLevels& levels;
    const std::string videoDirectory;

    // Control thread only.
    std::unique_ptr<Effect> runningEffect;
    std::unique_ptr<RunContext> runningContext;
    std::thread effectThread;

    // Guarded by statusMutex: written by the control thread and by an effect
    // thread whose effect ended on its own.
    mutable std::mutex statusMutex;
    std::string statusState = "off";
    std::string statusEffect;
    std::string statusColor;
    unsigned long currentRunNumber = 0;
};
