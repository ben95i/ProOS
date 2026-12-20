// orbits.cpp — two glowing orbs circling the centre, half a turn apart
//
// The orbs' glow is a sprite generated when the effect starts (no image
// files). Each orb slowly fades to a new palette colour, holds it, then moves
// on; both run on the effect clock.

#include "effect.h"
#include "effectclock.h"
#include "ledframe.h"

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <stdexcept>
#include <string>
#include <vector>

namespace {

// --- MOTION ---
constexpr float SCENE_CENTER_X = 0.5f;
constexpr float SCENE_CENTER_Y = 0.5f;
constexpr float KINETIC_ORBIT_RADIUS = 0.25f;
constexpr float KINETIC_ORBIT_SPEED = 1.25f;   // radians per second
constexpr float RENDERED_DOT_SIZE = 0.75f;    // sprite width in normalised units

// --- PROCEDURAL SPRITE SHAPE ---
constexpr int SPRITE_RESOLUTION = 128;           // texels per side
constexpr float SPRITE_FALLOFF_EXPONENT = 3.0f;  // higher = tighter halo
constexpr float SPRITE_CORE_RADIUS = 0.32f;      // white core size, fraction of sprite radius
constexpr float SPRITE_CORE_WHITENESS = 0.85f;   // 1.0 = pure white centre


// --- COLOUR CYCLE ---
constexpr float COLOR_HOLD_SECONDS = 9.0f;    // time parked on one colour
constexpr float COLOR_FADE_SECONDS = 5.0f;    // time spent crossfading
constexpr float ORB_SATURATION = 1.0f;
constexpr float ORB_BRIGHTNESS = 1.0f;
constexpr int SECOND_ORB_PALETTE_OFFSET = 4;  // half the palette: orbs stay opposed

// Hues (degrees) the orbs walk through, in order. The palette is arranged so
// that entries four apart are near-complementary, which keeps the two orbs
// contrasting the way the original green/violet pair did.
constexpr float ORB_HUE_PALETTE[] = {
    130.0f,  // green   (the original green_dot)
    270.0f,  // violet  (the original purple_dot)
     20.0f,  // vermilion
    190.0f,  // cyan
    320.0f,  // pink
     90.0f,  // lime
    240.0f,  // blue
     55.0f,  // amber
};
constexpr int ORB_HUE_PALETTE_SIZE =
    static_cast<int>(sizeof(ORB_HUE_PALETTE) / sizeof(ORB_HUE_PALETTE[0]));

// ---------------------------------------------------------------------------
// Procedural sprite
// ---------------------------------------------------------------------------
// The blob is stored colour-free: `glow` is the overall brightness envelope and
// `core` is how white-hot that texel is. Tinting happens at blit time, so a
// colour change costs nothing - the texture is generated exactly once.
struct SpriteTexel {
    float glow;  // 0..1 brightness envelope
    float core;  // 0..1 how white-hot this texel is
};

class RadialGlowSprite {
public:
    // Fills the sprite at `resolutionPerSide` texels a side: a soft round glow
    // with a white-hot core, colour-free.
    void generateTexture(int resolutionPerSide) {
        resolution = resolutionPerSide;
        texels.assign(static_cast<size_t>(resolution) * resolution, {0.0f, 0.0f});

        const float inverseHalfSpan = 2.0f / static_cast<float>(resolution);

        for (int texelRow = 0; texelRow < resolution; ++texelRow) {
            // map texel centres onto [-1, +1]
            const float offsetY = (static_cast<float>(texelRow) + 0.5f) * inverseHalfSpan - 1.0f;

            for (int texelColumn = 0; texelColumn < resolution; ++texelColumn) {
                const float offsetX = (static_cast<float>(texelColumn) + 0.5f) * inverseHalfSpan - 1.0f;

                const float squaredDistance = offsetX * offsetX + offsetY * offsetY;
                if (squaredDistance >= 1.0f) {
                    continue;  // stays {0, 0}: fully dark
                }

                // A bell built on (1 - d^2) is flat-topped at the centre. The old
                // (1 - d)^n curve came to a cusp there, which put the steepest part
                // of the whole sprite exactly where the white core sits.
                const float brightnessEnvelope =
                    std::pow(1.0f - squaredDistance, SPRITE_FALLOFF_EXPONENT);

                // The core gets its own radius rather than being a high power of the
                // envelope, so its width can be tuned against the LED spacing directly.
                float whiteHotness = 0.0f;
                const float coreRatio = std::sqrt(squaredDistance) / SPRITE_CORE_RADIUS;
                if (coreRatio < 1.0f) {
                    const float coreBump = 1.0f - coreRatio * coreRatio;
                    whiteHotness = SPRITE_CORE_WHITENESS * coreBump * coreBump;
                }

                texels[static_cast<size_t>(texelRow) * resolution + texelColumn] =
                    {brightnessEnvelope, whiteHotness};
            }
        }
    }

    // Bilinear lookup. Nearest-neighbour made an LED hold one texel's value and
    // then jump to the next as the orb crawled past, which read as a flicker on
    // the steep centre; interpolating makes the value move continuously instead.
    SpriteTexel sampleTexel(float textureCoordinateU, float textureCoordinateV) const {
        const float texelSpaceX = textureCoordinateU * static_cast<float>(resolution) - 0.5f;
        const float texelSpaceY = textureCoordinateV * static_cast<float>(resolution) - 0.5f;

        const float flooredX = std::floor(texelSpaceX);
        const float flooredY = std::floor(texelSpaceY);
        const int baseColumn = static_cast<int>(flooredX);
        const int baseRow = static_cast<int>(flooredY);
        const float fractionX = texelSpaceX - flooredX;
        const float fractionY = texelSpaceY - flooredY;

        const SpriteTexel& topLeft = fetchClamped(baseColumn, baseRow);
        const SpriteTexel& topRight = fetchClamped(baseColumn + 1, baseRow);
        const SpriteTexel& bottomLeft = fetchClamped(baseColumn, baseRow + 1);
        const SpriteTexel& bottomRight = fetchClamped(baseColumn + 1, baseRow + 1);

        auto blendFour = [&](float valueTopLeft, float valueTopRight,
                             float valueBottomLeft, float valueBottomRight) {
            const float topEdge = valueTopLeft + (valueTopRight - valueTopLeft) * fractionX;
            const float bottomEdge = valueBottomLeft + (valueBottomRight - valueBottomLeft) * fractionX;
            return topEdge + (bottomEdge - topEdge) * fractionY;
        };

        return {blendFour(topLeft.glow, topRight.glow, bottomLeft.glow, bottomRight.glow),
                blendFour(topLeft.core, topRight.core, bottomLeft.core, bottomRight.core)};
    }

private:
    // The texel at a column and row, held to the sprite's edge.
    const SpriteTexel& fetchClamped(int texelColumn, int texelRow) const {
        const int clampedColumn = std::clamp(texelColumn, 0, resolution - 1);
        const int clampedRow = std::clamp(texelRow, 0, resolution - 1);
        return texels[static_cast<size_t>(clampedRow) * resolution + clampedColumn];
    }

    int resolution = 0;
    std::vector<SpriteTexel> texels;
};

// ---------------------------------------------------------------------------
// Colour cycling
// ---------------------------------------------------------------------------
// Eases 0-1 in and out: smoothStepCurve(0.5f) -> 0.5f, flat at both ends.
inline float smoothStepCurve(float linearRatio) {
    return linearRatio * linearRatio * (3.0f - 2.0f * linearRatio);
}

// HSV to 8-bit RGB, the hue in degrees and the others 0-1, each channel
// rounded: convertHsvToRgb(120.0f, 1.0f, 1.0f) -> {0, 255, 0}
inline RgbColor convertHsvToRgb(float hueDegrees, float saturation, float brightness) {
    hueDegrees = std::fmod(hueDegrees, 360.0f);
    if (hueDegrees < 0.0f) {
        hueDegrees += 360.0f;
    }

    const float chroma = brightness * saturation;
    const float sextant = hueDegrees / 60.0f;
    const float secondaryComponent = chroma * (1.0f - std::fabs(std::fmod(sextant, 2.0f) - 1.0f));
    const float matchValue = brightness - chroma;

    float redFloat = 0.0f, greenFloat = 0.0f, blueFloat = 0.0f;
    switch (static_cast<int>(sextant) % 6) {
        case 0: redFloat = chroma; greenFloat = secondaryComponent; break;
        case 1: redFloat = secondaryComponent; greenFloat = chroma; break;
        case 2: greenFloat = chroma; blueFloat = secondaryComponent; break;
        case 3: greenFloat = secondaryComponent; blueFloat = chroma; break;
        case 4: redFloat = secondaryComponent; blueFloat = chroma; break;
        default: redFloat = chroma; blueFloat = secondaryComponent; break;
    }

    return {static_cast<uint8_t>((redFloat + matchValue) * 255.0f + 0.5f),
            static_cast<uint8_t>((greenFloat + matchValue) * 255.0f + 0.5f),
            static_cast<uint8_t>((blueFloat + matchValue) * 255.0f + 0.5f)};
}

// Holds on a palette hue, then sweeps to the next one along the shorter arc of
// the colour wheel so the transition stays saturated instead of washing out
// through grey the way a straight RGB blend would.
//
// Time arrives as a double: a float count of seconds loses its fine steps after
// about a day of running, which showed as stepped fades and a stuttering orbit.
inline RgbColor resolvePaletteColor(double elapsedSeconds, int paletteOffset) {
    constexpr double fullCycleSeconds = COLOR_HOLD_SECONDS + COLOR_FADE_SECONDS;

    const long long cyclesCompletedTotal = static_cast<long long>(elapsedSeconds / fullCycleSeconds);
    const float secondsIntoCycle = static_cast<float>(
        elapsedSeconds - static_cast<double>(cyclesCompletedTotal) * fullCycleSeconds);
    const int cyclesCompleted = static_cast<int>(cyclesCompletedTotal % ORB_HUE_PALETTE_SIZE);

    float blendRatio = 0.0f;
    if (secondsIntoCycle > COLOR_HOLD_SECONDS) {
        blendRatio = smoothStepCurve((secondsIntoCycle - COLOR_HOLD_SECONDS) / COLOR_FADE_SECONDS);
    }

    const int currentSlot = (cyclesCompleted + paletteOffset) % ORB_HUE_PALETTE_SIZE;
    const int upcomingSlot = (currentSlot + 1) % ORB_HUE_PALETTE_SIZE;

    const float currentHue = ORB_HUE_PALETTE[currentSlot];
    float hueDifference = ORB_HUE_PALETTE[upcomingSlot] - currentHue;
    if (hueDifference > 180.0f) {
        hueDifference -= 360.0f;
    }
    if (hueDifference < -180.0f) {
        hueDifference += 360.0f;
    }

    return convertHsvToRgb(currentHue + hueDifference * blendRatio, ORB_SATURATION, ORB_BRIGHTNESS);
}

// ---------------------------------------------------------------------------
// Renderer
// ---------------------------------------------------------------------------
// Screen blend: 255 - (255 - a)(255 - b)/255, rounded once at the end so the
// result never jitters by a level from repeated truncation.
inline uint8_t screenBlendChannel(uint8_t existingValue, float incomingValue) {
    const float clampedIncoming = std::clamp(incomingValue, 0.0f, 255.0f);
    const float blended =
        255.0f - (255.0f - static_cast<float>(existingValue)) * (255.0f - clampedIncoming) / 255.0f;
    return static_cast<uint8_t>(blended + 0.5f);
}

// Draws one orb's sprite, tinted, onto every LED it covers, screen-blended
// over what is already there: the LED colours in `renderingColorBuffer` follow
// `layoutPixels`, one each.
void drawSpriteBlended(const std::vector<LedPixel>& layoutPixels, std::vector<RgbColor>& renderingColorBuffer,
                       const RadialGlowSprite& glowSprite, const RgbColor& spriteTint, float positionCenterX,
                       float positionCenterY, float scaledDrawSize) {
    const float halfSizeBoundary = scaledDrawSize * 0.5f;
    const float inverseDrawSize = 1.0f / scaledDrawSize;

    const float tintRed = static_cast<float>(spriteTint.red);
    const float tintGreen = static_cast<float>(spriteTint.green);
    const float tintBlue = static_cast<float>(spriteTint.blue);

    const size_t totalPixels = layoutPixels.size();
    for (size_t ledIndex = 0; ledIndex < totalPixels; ++ledIndex) {
        const LedPixel& currentPixel = layoutPixels[ledIndex];

        const float distanceDeltaX = currentPixel.normX - positionCenterX;
        if (distanceDeltaX < -halfSizeBoundary || distanceDeltaX > halfSizeBoundary) {
            continue;
        }
        const float distanceDeltaY = currentPixel.normY - positionCenterY;
        if (distanceDeltaY < -halfSizeBoundary || distanceDeltaY > halfSizeBoundary) {
            continue;
        }

        const float mappedTextureU = (distanceDeltaX + halfSizeBoundary) * inverseDrawSize;
        const float mappedTextureV = (distanceDeltaY + halfSizeBoundary) * inverseDrawSize;

        const SpriteTexel sampledTexel = glowSprite.sampleTexel(mappedTextureU, mappedTextureV);
        if (sampledTexel.glow <= 0.0f) {
            continue;  // outside the circle, nothing to add
        }

        const float glowLevel = sampledTexel.glow;
        const float coreLevel = sampledTexel.core;
        const float tintWeight = 1.0f - coreLevel;

        // channel = glow * (tint * (1 - core) + white * core)
        const float addedRed = glowLevel * (tintRed * tintWeight + 255.0f * coreLevel);
        const float addedGreen = glowLevel * (tintGreen * tintWeight + 255.0f * coreLevel);
        const float addedBlue = glowLevel * (tintBlue * tintWeight + 255.0f * coreLevel);

        // Screen blend rather than a clamped add. Where the two halos overlap,
        // a straight add clips each channel at a different moment, so the
        // overlap region snaps toward white and shifts hue as the orbs sweep.
        // Screening rolls off smoothly and never exceeds full scale.
        RgbColor& destination = renderingColorBuffer[ledIndex];
        destination.red = screenBlendChannel(destination.red, addedRed);
        destination.green = screenBlendChannel(destination.green, addedGreen);
        destination.blue = screenBlendChannel(destination.blue, addedBlue);
    }
}

// ---------------------------------------------------------------------------
// Effect
// ---------------------------------------------------------------------------
class OrbitsEffect : public Effect {
public:
    // Throws std::invalid_argument for a layout with no LEDs.
    explicit OrbitsEffect(const LedLayout& layout)
        : layoutPixels(layout.getPixels()),
          sceneColorBuffer(layoutPixels.size(), RgbColor{0, 0, 0}),
          frame(layout) {
        if (layoutPixels.empty() == true) {
            throw std::invalid_argument("layout produced no pixels, nothing to render");
        }
        glowSprite.generateTexture(SPRITE_RESOLUTION);
    }

    void run(EffectContext& context) override {
        // the animation's time, run at the speed the website sets
        EffectClock effectClock(context);
        FrameTimer frameTimer(FRAME_PERIOD_60_FPS);

        do {
            drawFrame(effectClock.elapsedSeconds());
            context.showFrame(frame.bytes());
        } while (frameTimer.waitForNextFrame(context));
    }

private:
    // Draws both orbs at `totalElapsedApplicationSeconds` of animation into the frame.
    // Every LED is rewritten each frame and unmapped indexes stay dark, so the
    // frame never needs clearing.
    void drawFrame(double totalElapsedApplicationSeconds) {
        std::fill(sceneColorBuffer.begin(), sceneColorBuffer.end(), RgbColor{0, 0, 0});

        const double orbitAngleRadians = totalElapsedApplicationSeconds * static_cast<double>(KINETIC_ORBIT_SPEED);
        const float orbitCosine = static_cast<float>(std::cos(orbitAngleRadians));
        const float orbitSine = static_cast<float>(std::sin(orbitAngleRadians));

        // The second orb is exactly half a turn behind, so its offsets are negated.
        const float calculatedOrbPositionX1 = SCENE_CENTER_X + orbitCosine * KINETIC_ORBIT_RADIUS;
        const float calculatedOrbPositionY1 = SCENE_CENTER_Y + orbitSine * KINETIC_ORBIT_RADIUS;
        const float calculatedOrbPositionX2 = SCENE_CENTER_X - orbitCosine * KINETIC_ORBIT_RADIUS;
        const float calculatedOrbPositionY2 = SCENE_CENTER_Y - orbitSine * KINETIC_ORBIT_RADIUS;

        const RgbColor firstOrbColor = resolvePaletteColor(totalElapsedApplicationSeconds, 0);
        const RgbColor secondOrbColor =
            resolvePaletteColor(totalElapsedApplicationSeconds, SECOND_ORB_PALETTE_OFFSET);

        drawSpriteBlended(layoutPixels, sceneColorBuffer, glowSprite, firstOrbColor, calculatedOrbPositionX1,
                          calculatedOrbPositionY1, RENDERED_DOT_SIZE);
        drawSpriteBlended(layoutPixels, sceneColorBuffer, glowSprite, secondOrbColor, calculatedOrbPositionX2,
                          calculatedOrbPositionY2, RENDERED_DOT_SIZE);

        for (size_t ledIndex = 0; ledIndex < layoutPixels.size(); ++ledIndex) {
            frame.setLed(layoutPixels[ledIndex], sceneColorBuffer[ledIndex]);
        }
    }

    const std::vector<LedPixel>& layoutPixels;
    RadialGlowSprite glowSprite;
    std::vector<RgbColor> sceneColorBuffer;
    LedFrame frame;
};

}  // namespace

std::unique_ptr<Effect> makeOrbitsEffect(const LedLayout& layout, const EffectArguments&) {
    return std::make_unique<OrbitsEffect>(layout);
}
