/*
 * -----------------------------------------------------------
 * Bedroom Hub External - LED strip effects
 * What the sketch needs of effects.cpp: the strip's length, the effects it can
 * start and the calls that run them. See effects.cpp for how they fit together.
 * -----------------------------------------------------------
 */

#ifndef BEDROOMHUBEXT_EFFECTS_H
#define BEDROOMHUBEXT_EFFECTS_H

#include <Arduino.h>
#include <Adafruit_NeoPixel.h>

// number of pixels on the strip (change to match hardware)
#define NUM_LEDS 60

// The strip, defined in the sketch. The effects only fill its pixel buffer;
// the sketch alone calls show().
extern Adafruit_NeoPixel strip;

// --- the effects startEffect() takes ---
const uint8_t effectNone    = 0; // no animation running
const uint8_t effectRainbow = 1; // rainbow hues trailing up the strip
const uint8_t effectCycle   = 2; // whole strip cycling through hues
const uint8_t effectSweep   = 4; // loading bar filling the strip, alternating ends
const uint8_t effectStars   = 5; // single pixels twinkling on a dark blue sky
const uint8_t effectAurora  = 6; // green, teal and violet curtains drifting
const uint8_t effectComet   = 7; // a bright head and tail crossing, a new color each pass
const uint8_t effectRipples = 8; // rings of color spreading from the middle

// Selects an effect from the start of its animation: startEffect(effectStars)
void startEffect(uint8_t mode);
// Freezes the selected effect on the frame it shows.
void pauseEffect();
// Selects no effect; true when one was selected, running or paused.
bool endEffect();
// True while an effect is selected and not paused.
bool effectIsActive();
// The effect selected, running or paused, or effectNone: selectedEffect() -> effectAurora
uint8_t selectedEffect();
// Draws the selected effect's current frame into the pixel buffer; false, with
// nothing drawn, when no effect is selected.
bool drawEffectFrame();
// Draws the next frame when one is due; true when it did, with the animation
// time the frame stands for in frameElapsedMs.
bool prepareEffectFrame(unsigned long now, uint16_t* frameElapsedMs);
// Moves the effect on once the frame prepareEffectFrame() drew has been shown.
void commitEffectFrame(unsigned long now, uint16_t frameElapsedMs);
// Scales a packed color toward black: scaleColor(0xFF8000, 127) -> 0x7F4000
uint32_t scaleColor(uint32_t color, uint8_t scale);

#endif
