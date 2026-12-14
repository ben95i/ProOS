// effects.cpp — the effects pixelserver plays, and the helpers they share
// (EffectArguments, EffectClock, FrameTimer in effect.h)

#include "effect.h"

// Each effect's factory, in its own file.
std::unique_ptr<Effect> makeChaseEffect(const LedLayout& layout, const EffectArguments& arguments);
std::unique_ptr<Effect> makeMazeEffect(const LedLayout& layout, const EffectArguments& arguments);
std::unique_ptr<Effect> makeMiamiEffect(const LedLayout& layout, const EffectArguments& arguments);
std::unique_ptr<Effect> makeNoiseEffect(const LedLayout& layout, const EffectArguments& arguments);
std::unique_ptr<Effect> makeOrbitsEffect(const LedLayout& layout, const EffectArguments& arguments);
std::unique_ptr<Effect> makeOscopeEffect(const LedLayout& layout, const EffectArguments& arguments);
std::unique_ptr<Effect> makeSpectroEffect(const LedLayout& layout, const EffectArguments& arguments);
std::unique_ptr<Effect> makeStripesEffect(const LedLayout& layout, const EffectArguments& arguments);
std::unique_ptr<Effect> makeTextScrollEffect(const LedLayout& layout, const EffectArguments& arguments);

namespace {

struct NamedEffectFactory {
    const char* effectName;
    EffectFactory makeEffect;
};

// Every effect by the name the website plays it by (LED_EFFECTS in
// shared/html/opts.js, ledShuffle in shared/nodeapi/opts.json). A new effect
// is a file of its own with a factory, declared above and listed here.
const NamedEffectFactory EFFECT_FACTORIES[] = {
    {"chase", makeChaseEffect},
    {"maze", makeMazeEffect},
    {"miami", makeMiamiEffect},
    {"noise", makeNoiseEffect},
    {"orbits", makeOrbitsEffect},
    {"oscope", makeOscopeEffect},
    {"spectro", makeSpectroEffect},
    {"stripes", makeStripesEffect},
    {"textscroll", makeTextScrollEffect},
};

}  // namespace

EffectFactory findEffectFactory(const std::string& effectName) {
    for (const NamedEffectFactory& namedFactory : EFFECT_FACTORIES) {
        if (effectName == namedFactory.effectName) {
            return namedFactory.makeEffect;
        }
    }
    return nullptr;
}

std::string EffectArguments::text(const std::string& name, const std::string& fallback) const {
    const auto foundValue = values.find(name);
    if (foundValue == values.end()) {
        return fallback;
    }
    return foundValue->second;
}

EffectClock::EffectClock(const EffectContext& speedSourceContext)
    : speedSource(speedSourceContext),
      lastReadTime(SteadyClock::now()),
      animationSeconds(0.0) {}

double EffectClock::elapsedSeconds() {
    const auto readTime = SteadyClock::now();
    const double realSecondsSinceLastRead =
        std::chrono::duration<double>(readTime - lastReadTime).count();
    lastReadTime = readTime;
    const double animationSecondsSinceLastRead = realSecondsSinceLastRead * speedFactor();
    animationSeconds = animationSeconds + animationSecondsSinceLastRead;
    return animationSeconds;
}

double EffectClock::realSecondsFor(double animationSecondsToRun) const {
    return animationSecondsToRun / speedFactor();
}

FrameTimer::FrameTimer(SteadyClock::duration framePeriod)
    : period(framePeriod),
      nextFrameDeadline(SteadyClock::now()) {}

bool FrameTimer::waitForNextFrame(EffectContext& context) {
    nextFrameDeadline += period;
    const auto rightNow = SteadyClock::now();
    if (nextFrameDeadline < rightNow) {
        nextFrameDeadline = rightNow;
    }
    return context.sleepUntil(nextFrameDeadline);
}
