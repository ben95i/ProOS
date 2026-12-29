// =====================================================================================
// lights.h
// BathroomLight: the LED outputs. LED0 is a 13-bit PWM LED with anti-logarithmic brightness
// (levels 0-255) and non-blocking fades; LED1 switches on and off; the on-board LED blinks for
// each command. turnLedOn() / turnLedOff() take either LED by its number. Call
// updatePwmLED0Fade(), updateFadePreview() and updateActivityLed() on every pass of loop().
// =====================================================================================
#pragma once

#include "common.h"

// ---- GPIO pins ----
const uint8_t LED1_POWER_PIN = 18;     // GP18 = physical pin 24
const uint8_t PWM_LED0_POWER_PIN = 19; // GP19 = physical pin 25

// ---- LED1 ----
extern bool led1On; // LED1 switches on and off at once, it has no fade

// ---- LED0's PWM ----
const uint8_t PWM_MAX_LEVEL = 255;             // API brightness range: 0 = off, 255 = 100%
const uint16_t PWM_DUTY_MAX = 8191;              // 13-bit duty cycle: 0 = off, 8191 = always on
// The PWM counter runs from the system clock through a whole-number divider, so every period is
// exactly the same length (a fractional divider is dithered, which shimmers at low brightness).
// At 125MHz with 8191 counts: 1 = 15.3kHz, 2 = 7.6kHz. Each duty count lasts the divider x 8ns.
// Divider 1 keeps the 15.3kHz that 4095 counts at divider 2 gave, with twice the duty steps, so
// a slow fade's dim end moves in steps half the size (2.5% of the light at the dimmest, not 5%).
const uint32_t PWM_CLOCK_DIVIDER = 1;
static_assert(PWM_CLOCK_DIVIDER >= 1 && PWM_CLOCK_DIVIDER <= 255, "the PWM clock divider must be 1-255");
const uint32_t PWM_CLOCKS_PER_PERIOD = PWM_DUTY_MAX * PWM_CLOCK_DIVIDER; // system clocks in one PWM period
const uint32_t PWM_FREQUENCY_HZ = F_CPU / PWM_CLOCKS_PER_PERIOD;
extern int16_t pwmLED0Level;       // the nearest whole level, at least 1 while lit: 0 = off, 255 = 100%
extern int16_t pwmLED0TargetLevel; // level the LED is at or heading to, a fade runs until it is there

// ---- LED0's fade preview ----
// A fade preview shows a new fade time: LED0 fades to the opposite of where it is (off when it
// is on, the on level when it is off), holds there, then fades back. Any other change to LED0
// ends it at once and takes over from wherever the preview had got to.
enum FadePreviewPhase {
  FADE_PREVIEW_IDLE,     // no preview running
  FADE_PREVIEW_OUT,      // fading to the opposite level
  FADE_PREVIEW_HOLD,     // holding there for FADE_PREVIEW_HOLD_MS
  FADE_PREVIEW_BACK      // fading back to fadePreviewReturnLevel
};
extern FadePreviewPhase fadePreviewPhase;

// ---- start-up ----
void forceRegulatorPwmMode();

// ---- LED0: level and fades ----
int16_t clampPwmLevel(int16_t requestedLevel);
void setPwmLED0(int16_t requestedLevel);
bool pwmLED0FadeRunning();
uint32_t led0FullFadeTenths(uint8_t fadeTime);
int16_t led0SettledLevel();
void updatePwmLED0Fade();

// ---- LED0: fade preview ----
void startFadePreview();
void endFadePreview();
void updateFadePreview();

// ---- LED1 ----
void setLED1(bool turnOn);

// ---- either LED, by its number ----
bool ledIsOnOrFadingOn(uint8_t led);
int16_t ledOnState(uint8_t led);
void turnLedOn(uint8_t led, int16_t pwmLevel);
void turnLedOff(uint8_t led);
void logLedTurningOn(uint8_t led, const char *reason);
void logLedTurningOff(uint8_t led, const char *reason);

// ---- activity LED (the on-board LED) ----
void blinkActivityLed();
void updateActivityLed();
