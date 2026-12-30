/*
 * -----------------------------------------------------------
 * Bedroom Hub External - LED strip effects
 * The background animations of the WS2812 strip: their tuning constants, their
 * state (which effect, paused or not, how far through its animation), the
 * frame clock and one draw function per effect. The sketch owns the strip
 * object and the hub link; nothing here reads the link or writes the strip, so
 * the sketch decides when a frame may be shown (see serviceEffects() there).
 *
 * How the sketch uses it:
 *   startEffect(effectRainbow)            pick an effect, from its beginning,
 *                                         fading in over what the strip shows
 *   prepareEffectFrame(now, &elapsedMs)   true: a frame is due and is drawn
 *   strip.show()                          the sketch shows it, the link idle
 *   commitEffectFrame(now, elapsedMs)     the frame was shown: move on
 *   pauseEffect() / endEffect()           freeze the effect / select none
 *   effectIsActive() / selectedEffect()   is one running / which one is selected
 *
 * No effect may jump: every one is drawn from its phase so that neighboring
 * phases give neighboring pictures, its loop closes on itself, and anything
 * that appears or changes color eases in (easeLevel(), spanLevel()). The board
 * multiplies in its 16-bit int unless one side is widened first, and 255 * 255
 * does not fit a signed one, nor 255 * 511 an unsigned one: widen to 32 bits,
 * as mixChannel() does.
 *
 * A new effect is a draw<Name>Frame() function, a mode constant in effects.h,
 * a row in effectTiming() and a case in drawEffectFrame().
 * -----------------------------------------------------------
 */

#include <Arduino.h>
#include "effects.h"

// --- effect frame rate (one shared clock for every effect) ---
// How often any running effect redraws. Smoothness only: each effect's speed is
// set separately below and metered against elapsed time, so changing this does
// not change how fast anything moves. Lower draws more finely but spends more
// time with interrupts off (a 60-pixel show() blanks them for ~1.9 ms, so 30 ms
// spends about 6% of the time unable to receive); higher makes each frame's
// jump coarser. To slow an effect down, lower its step constant instead -
// raising this keeps the jump as large and only shows it less often, which is
// what reads as stepping. Valid: 10..1000. Useful: 20..40.
const uint16_t EFFECT_INTERVAL_MS = 30;

// --- per-effect speed ---
// Each effect advances by its own step every EFFECT_INTERVAL_MS, metered from
// elapsed milliseconds rather than applied whole per frame, so the step is a
// true rate: a delayed or skipped frame changes how finely the animation is
// drawn, never how fast it travels.
//
// Hue steps are in hue units per frame (65536 units = full wheel):
//   seconds per wheel = 65536 * EFFECT_INTERVAL_MS / (step * 1000)
//   Valid 1..65535, useful 20..800 (about 98 s to 2.5 s per wheel at 30 ms).
//   Past ~800 the per-frame color jump shows as stepping.
const uint16_t RAINBOW_HUE_STEP  = 100; // 200 = ~9.8 s per full wheel at 30 ms
const uint16_t CYCLE_HUE_STEP    = 65;  // 150 = ~13.1 s per full wheel at 30 ms

// Pattern steps are in hundredths of a pixel per frame (100 = 1 px):
//   pixels per second = step * 10 / EFFECT_INTERVAL_MS
//   Valid 1..65535, useful 20..300 (6.7 to 100 px/s at 30 ms). Sub-pixel steps
//   let a pattern crawl on the shared clock instead of needing its own longer
//   frame interval; above 100 it skips pixels and looks choppy.
const uint16_t BAR_PIXEL_STEP    = 80; // 100 = 1.00 px/frame = 33 px/s at 30 ms

// Time steps are in hundredths of a time unit per frame, for the effects drawn
// from a place in a loop rather than from a hue or a pixel position (stars,
// aurora, comet, ripples). One loop is TIME_LOOP_UNITS (32768) time units, and everything
// in such an effect repeats a whole number of times in it, so the loop closes
// with no jump:
//   seconds per loop = 32768 * EFFECT_INTERVAL_MS / (step * 10)
//   Valid 1..65535, useful 100..1500 (16 minutes to 65 s per loop at 30 ms).
//   Doubling a step doubles that effect's speed.
const uint16_t STARS_TIME_STEP   = 273; // 273 = a 6 minute loop at 30 ms
const uint16_t AURORA_TIME_STEP  = 273; // 273 = a 6 minute loop at 30 ms
const uint16_t COMET_TIME_STEP   = 273; // 273 = a 6 minute loop at 30 ms
const uint16_t RIPPLES_TIME_STEP = 273; // 273 = a 6 minute loop at 30 ms

// Ceiling on the elapsed time one frame may absorb, in frame intervals. A
// small gap is caught up smoothly; a long one - the holdoff during a command
// burst - is clamped so the animation resumes where it paused instead of
// jumping. Valid: 1..8 (1 = never catch up; that time is simply lost).
const uint8_t EFFECT_CATCHUP_FRAMES = 3;

// Gamma correction makes mid-range colors look right, but compresses the low
// end hard enough that a channel crossing the bottom of its range can pop on a
// slow fade. Set to 0 for a linear ramp: flatter, but perfectly even.
#define EFFECT_USE_GAMMA 1

// Spatial hue dither for the color-cycle effect, in hue units. That effect
// shows one color on every pixel, so when a channel's output steps by one -
// unavoidable, since the strip takes whole 0-255 values and near red/orange the
// green channel has few levels left after gamma and brightness scaling - all 60
// pixels step at the same instant and the strip visibly jumps. Fanning the
// pixels over a tiny hue range staggers those steps into a dissolve between two
// adjacent levels. The spread wants to be roughly the hue distance between two
// output steps: a few hundred units near the bottom of a channel.
//   Valid 0..65535, useful 300..1200. 0 makes every pixel identical (and the
//   strip jump); above ~2000 the spread shows as a faint gradient.
const uint16_t CYCLE_DITHER_SPREAD = 700;
// Step between neighboring pixels' dither ranks. Coprime with NUM_LEDS so the
// ranks form a permutation and adjacent pixels get widely separated offsets -
// a scattered dissolve rather than an edge wiping along the strip. Any coprime
// value works; 23 and 60 are.
const uint16_t CYCLE_DITHER_STRIDE = 23;

// --- start fade ---
// How long a newly started effect takes to fade in over what the strip was
// showing (another effect, a solid color or nothing), so an effect never cuts
// in. The effect runs from its first frame meanwhile; only the mix changes.
//   Valid 0..5000 (0 = the effect appears at once). Useful 400..1500.
const uint16_t EFFECT_START_FADE_MS = 800;

// --- loading bar effect ---
// How far the loading bar's background is scaled toward black (255 = left
// alone). Bar and background are opposite hues, which separates them by color;
// dimming the background separates them by brightness too, so the fill edge
// stays obvious whichever random pair comes up.
//   Useful: 20..80. Above ~100 a bright background can rival the bar.
const uint8_t BAR_BACK_SCALE  = 45;
// The bar's front is a soft edge this many pixels deep, eased from the
// background color to the bar's, and it moves in 1/16ths of a pixel, so the
// bar glides along the strip rather than lighting a whole pixel at a time.
//   Valid 1..60, useful 4..12. 1 is a hard edge.
const uint8_t BAR_EDGE_PIXELS = 8;
// Each pass begins with the whole strip, still the color of the bar that just
// filled it, easing to the new background before the new bar sets off. This is
// how long that takes, as the distance the bar would travel meanwhile:
//   seconds = pixels * 100 * EFFECT_INTERVAL_MS / (BAR_PIXEL_STEP * 1000)
//   40 is 1.5 s at a step of 80. Valid 1..120.
const uint8_t BAR_TURN_PIXELS = 40;
// One pass, in pixels of travel: the turn, the strip, and the edge leaving it.
#define BAR_PASS_PIXELS ((uint16_t)BAR_TURN_PIXELS + NUM_LEDS + BAR_EDGE_PIXELS)
#if NUM_LEDS < 2
#error "NUM_LEDS must be at least 2 (the loading bar needs somewhere to fill)"
#endif

// The step constants above as phase units per millisecond, in 1/4096ths fixed
// point, rounded to nearest and folded by the compiler. The sub-unit precision
// lets a slow animation advance a fraction of a step per frame instead of
// rounding down to nothing. A uint16_t step can never push one clamped frame's
// advance (rate * EFFECT_INTERVAL_MS * EFFECT_CATCHUP_FRAMES) near the 32-bit
// accumulator's limit, so no range guard is needed.
#define HUE_RATE(stepPerFrame) \
  ((((uint32_t)(stepPerFrame) << 12) + (EFFECT_INTERVAL_MS / 2)) / EFFECT_INTERVAL_MS)
#define PIXEL_RATE_(stepPerFrame) \
  ((((uint32_t)(stepPerFrame) << 12) + (50UL * EFFECT_INTERVAL_MS)) / (100UL * EFFECT_INTERVAL_MS))

// One full period of each effect's phase, in the same units. The phase is
// wrapped to this after every advance, so the accumulator can neither drift nor
// overflow however long an effect runs.
#define HUE_PERIOD   (65536UL << 12)                          // one color wheel
#define BAR_PERIOD   ((uint32_t)(2 * BAR_PASS_PIXELS) << 12)  // both fill passes
// A time step is in hundredths per frame, as a pixel step is, so it shares
// that conversion.
#define TIME_RATE(stepPerFrame) PIXEL_RATE_(stepPerFrame)
#define TIME_LOOP_UNITS 32768UL                               // time units in one loop
#define TIME_PERIOD  (TIME_LOOP_UNITS << 12)                  // one loop

// --- stars effect ---
// Each pixel twinkles on a cycle of its own: one of these many cycles per
// loop (6, 8, 9, 10 or 12 seconds each at a 6 minute loop), started at its own
// point. In each cycle the pixel either stays dark or fades up to STARS_COLOR
// and back down.
const uint8_t starsCyclesPerLoop[] = { 60, 45, 40, 36, 30 };
const uint8_t starsCycleKinds = sizeof(starsCyclesPerLoop) / sizeof(starsCyclesPerLoop[0]);
// A pixel is lit in a cycle when that cycle's random byte (0-255) is at or
// above this: 184 lights about 28% of the cycles. Valid 1..255, higher = fewer stars.
const uint8_t STARS_LIT_THRESHOLD = 184;
#define STARS_COLOR 0xE6EBFFUL // a star at its brightest, before gamma (soft white)
#define STARS_SKY   0x000005UL // the least each channel shows: a faint blue night sky

// --- aurora effect ---
// Two bands of smooth noise slide along the strip in opposite directions: the
// curtain sets each pixel's brightness, leaving dark gaps where it is low, and
// the shade picks its color from auroraPalette. Each band passes a whole number
// of noise cells per loop and repeats after that many cells, so the loop closes.
const uint8_t AURORA_CURTAIN_CELLS = 36; // curtain cells passing per loop
const uint8_t AURORA_SHADE_CELLS   = 22; // shade cells passing per loop
// Distance between neighboring pixels in 1/256ths of a noise cell: 23 gives a
// curtain about 11 pixels across. Valid 1..255, lower = wider.
const uint8_t AURORA_CURTAIN_SCALE = 23;
const uint8_t AURORA_SHADE_SCALE   = 13;
// How far round the palette the shade reaches, in 1/256ths of the whole
// palette: 333 is 1.3 times round, so every color gets its turn.
const uint16_t AURORA_PALETTE_REACH = 333;
// green, teal, violet, teal - red, green, blue of each, before gamma
const uint8_t auroraPalette[][3] = {
  { 0, 255, 90 }, { 0, 200, 190 }, { 120, 40, 255 }, { 0, 200, 190 }
};
const uint8_t auroraPaletteCount = sizeof(auroraPalette) / sizeof(auroraPalette[0]);

// --- soft shapes (comet, ripples) ---
// A bell curve, exp(-x * x) * 255 for x = 0, 1/8, 2/8 ... 20/8, read by
// effectBell(). In flash, as it is only read.
const uint8_t effectBellCurve[] PROGMEM = {
  255, 251, 240, 222, 199, 173, 145, 119, 94, 72, 53,
  38, 27, 18, 12, 8, 5, 3, 2, 1, 0
};
const uint8_t effectBellCurveLast = (sizeof(effectBellCurve) / sizeof(effectBellCurve[0])) - 1;
// A shape's width for effectBell(), as its reciprocal: 8192 / (width in
// pixels). The width is the distance from the shape's center at which it has
// dimmed to 37%.
#define BELL_INVERSE_WIDTH(widthPixels) ((uint16_t)((8192.0 / (widthPixels)) + 0.5))

// --- comet effect ---
// One bright head with a fading tail crosses the strip, pass after pass, each
// pass in a new color over a dim glow of the opposite color. Made to be seen
// as light on the floor, so the head is wide and the two colors far apart.
const uint8_t COMET_PASSES_PER_LOOP = 30; // 12 s a pass at a 6 minute loop
// How far round the wheel each pass's color is from the last, in hue units:
// 11/30 of the wheel, so 30 passes come back to the first color and the loop
// closes with the same change of color as any other pass.
const uint16_t COMET_HUE_STEP = 24030;
// The head's path, in pixels: it starts this far before the first pixel and
// ends this far past the last, so it and its tail come on and leave smoothly.
// The lead-in is 2.5 head widths, where the head's bell curve reaches nothing,
// and the lead-out most of the tail, so no light is on the strip when one pass
// ends and the next begins.
const uint8_t COMET_LEAD_IN_PIXELS  = 15;
const uint8_t COMET_LEAD_OUT_PIXELS = 30;
const uint16_t COMET_HEAD_INVERSE_WIDTH = BELL_INVERSE_WIDTH(6); // a head 6 pixels wide
const uint8_t COMET_TAIL_PIXELS = 40; // the tail has faded out this far behind the head
// The glow between passes: the opposite color at this much of full (0-255),
// added after gamma so it is not rounded away. Valid 0..255, useful 4..30.
const uint8_t COMET_BASE_SCALE = 10;
// The glow eases from the last pass's color to this pass's over this much of
// the pass, in 1/65536ths of it: 16384 is the first quarter (3 s of 12).
// Valid 1..65535.
const uint16_t COMET_BASE_TURN = 16384;

// --- ripples effect ---
// A ring of color starts at the middle of the strip and spreads to both ends,
// fading as it goes, one after another and each a new color. Made to be seen
// as light on the floor, as the comet is.
const uint8_t RIPPLES_PER_LOOP = 120; // a new ring every 3 s at a 6 minute loop
// How far round the wheel each ring's color is from the last: 46/120 of the
// wheel, so 120 rings come back to the first color (see COMET_HUE_STEP).
const uint16_t RIPPLES_HUE_STEP = 25122;
// Rings drawn at once: the newest and the ones before it still on the strip.
const uint8_t RIPPLES_RINGS_SHOWN = 3;
// How far a ring's radius grows in the time between two rings, in 1/16ths of
// a pixel: 264 is 16.5 pixels, so 5.5 pixels a second.
const uint16_t RIPPLES_GROWTH_SIXTEENTHS = 264;
// The radius at which a ring has faded out, in 1/16ths of a pixel (44 pixels).
// Past half the strip, so a ring is still seen as it reaches the ends.
const uint16_t RIPPLES_FADE_SIXTEENTHS = 704;
// A new ring eases up from nothing as its radius grows to this, in 1/16ths of
// a pixel (5.5 pixels, its first second), so it blooms at the middle rather
// than appearing at full. Valid 1..RIPPLES_FADE_SIXTEENTHS.
const uint16_t RIPPLES_RISE_SIXTEENTHS = 88;
const uint16_t RIPPLES_INVERSE_WIDTH = BELL_INVERSE_WIDTH(6.5); // a ring 6.5 pixels wide
#define RIPPLES_FLOOR 0x010104UL // the least each channel shows: a faint blue

// --- effect state (background animations) ---
static uint8_t effectMode = effectNone;
static bool effectPaused = false;
// How far the running effect is through its animation, in 1/4096ths of one
// phase unit - a hue unit for the hue effects, a pixel for the loading bar, a
// time unit for stars, aurora, comet and ripples.
// Only one effect is ever active, so they share this one accumulator;
// startEffect() zeroes it and commitEffectFrame() wraps it to the effect's
// period.
static uint32_t effectPhase = 0;
static unsigned long lastEffectUpdate = 0; // millis() of the last frame actually SHOWN

// --- start fade state ---
// The pixel bytes the strip held when the effect was started, as they were
// stored (brightness already applied), and how much of the fade from them has
// run, in animation time. EFFECT_START_FADE_MS means the fade is over.
static uint8_t startFadeSnapshot[(uint16_t)NUM_LEDS * 3];
static uint16_t startFadeElapsedMs = EFFECT_START_FADE_MS;

// --- loading bar state ---
// The bar re-rolls its colors on every pass, so it must notice a new one:
// barLastPass holds the pass the current colors were picked for, and
// BAR_PASS_NONE forces a fresh pick on the effect's first frame. barTurnColor
// is what the strip showed as the pass began: the last pass's bar, or black
// on the effect's first pass.
const uint8_t BAR_PASS_NONE = 255;
static uint8_t barLastPass = BAR_PASS_NONE;
static uint32_t barFillColor = 0;
static uint32_t barBackColor = 0;
static uint32_t barTurnColor = 0;

// Converts a 16-bit hue to the packed color the effects draw with, applying
// gamma correction unless EFFECT_USE_GAMMA is 0.
uint32_t effectHueColor(uint16_t hue) {
#if EFFECT_USE_GAMMA
  return strip.gamma32(strip.ColorHSV(hue));
#else
  return strip.ColorHSV(hue);
#endif
}

// Builds one frame of the rainbow effect: a full hue spread mapped across the
// strip, scrolled by the current phase so the colors trail up the strip.
void drawRainbowFrame() {
  uint16_t baseHue = (uint16_t)(effectPhase >> 12); // phase wraps at one wheel
  for (uint16_t _idx = 0; _idx < NUM_LEDS; _idx++) {
    uint16_t pixelHue = baseHue + (uint16_t)((uint32_t)_idx * 65536UL / NUM_LEDS);
    strip.setPixelColor(_idx, effectHueColor(pixelHue));
  }
}

// Builds one frame of the color-cycle effect: the whole strip shows the hue the
// phase sits on, walking the wheel as the phase advances. Each pixel is nudged
// by a fraction of CYCLE_DITHER_SPREAD so the strip does not cross an output
// quantization step all at once - see that constant.
void drawColorCycleFrame() {
  uint16_t baseHue = (uint16_t)(effectPhase >> 12); // phase wraps at one wheel
  for (uint16_t _idx = 0; _idx < NUM_LEDS; _idx++) {
    // scatter the dither ranks so neighbors are far apart in the spread
    uint16_t ditherRank = (uint16_t)(((uint32_t)_idx * CYCLE_DITHER_STRIDE) % NUM_LEDS);
    uint16_t hueOffset = (uint16_t)(((uint32_t)ditherRank * CYCLE_DITHER_SPREAD) / NUM_LEDS);
    strip.setPixelColor(_idx, effectHueColor(baseHue + hueOffset));
  }
}

// Scales a packed color toward black: 255 leaves it unchanged, 0 blacks it
// out. The +1 makes the divisor 256 so the scaling is a shift rather than a
// divide, and a scale of 255 still returns the color exactly.
uint32_t scaleColor(uint32_t color, uint8_t scale) {
  uint16_t _mul = (uint16_t)scale + 1;
  return strip.Color((uint8_t)((((color >> 16) & 0xFF) * _mul) >> 8),
                     (uint8_t)((((color >> 8) & 0xFF) * _mul) >> 8),
                     (uint8_t)(((color & 0xFF) * _mul) >> 8));
}

// The running effect's place in its loop, 0 .. TIME_LOOP_UNITS-1, for the
// effects drawn from time (stars, aurora, comet, ripples).
uint16_t effectLoopTime() {
  return (uint16_t)(effectPhase >> 12);
}

// A repeatable random byte for a number: the same number always gives the same
// byte, and neighboring numbers give unrelated ones. effectHash(7) -> 0..255
uint8_t effectHash(uint16_t number) {
  uint16_t mixed = number * 40503u;
  mixed ^= (mixed >> 7);
  mixed *= 25173u;
  mixed ^= (mixed >> 9);
  return (uint8_t)(mixed >> 4);
}

// Mixes two channel values: amount 0 gives the first, 255 (almost) the second.
// mixChannel(0, 200, 128) -> 100
uint8_t mixChannel(uint8_t first, uint8_t second, uint8_t amount) {
  int16_t difference = (int16_t)second - (int16_t)first;
  // in 32 bits: the product reaches 255 * 255, past the board's 16-bit int
  int32_t scaledDifference = (int32_t)difference * (int32_t)amount;
  int16_t change = (int16_t)(scaledDifference / 256);
  return (uint8_t)((int16_t)first + change);
}

// How far a value is through a span, as a level: 0 at none of it, 255 at all
// of it or beyond. spanLevel(40, 80) -> 127, spanLevel(90, 80) -> 255
uint8_t spanLevel(uint16_t value, uint16_t span) {
  if (value >= span) {
    return 255;
  }
  uint32_t scaledValue = (uint32_t)value * 255;
  return (uint8_t)(scaledValue / span);
}

// Eases a level so it sets off and arrives gently (smoothstep, 3f^2 - 2f^3):
// 0 stays 0 and 255 stays 255, with no kink at either end.
// easeLevel(64) -> 39, easeLevel(128) -> 128
uint8_t easeLevel(uint8_t level) {
  uint32_t levelSquared = (uint32_t)level * level;
  uint16_t slope = 768 - (2 * (uint16_t)level);
  return (uint8_t)((levelSquared * slope) >> 16);
}

// Mixes two packed colors channel by channel, as mixChannel() does.
uint32_t mixColor(uint32_t first, uint32_t second, uint8_t amount) {
  uint8_t red = mixChannel((uint8_t)(first >> 16), (uint8_t)(second >> 16), amount);
  uint8_t green = mixChannel((uint8_t)(first >> 8), (uint8_t)(second >> 8), amount);
  uint8_t blue = mixChannel((uint8_t)first, (uint8_t)second, amount);
  return strip.Color(red, green, blue);
}

// Gamma-corrects a packed color (unless EFFECT_USE_GAMMA is 0), then raises
// each channel to at least the floor color's. The floor is what keeps a dark
// background color from being rounded away to black by the gamma curve.
uint32_t effectColorWithFloor(uint32_t color, uint32_t floorColor) {
#if EFFECT_USE_GAMMA
  color = strip.gamma32(color);
#endif
  uint8_t red = max((uint8_t)(color >> 16), (uint8_t)(floorColor >> 16));
  uint8_t green = max((uint8_t)(color >> 8), (uint8_t)(floorColor >> 8));
  uint8_t blue = max((uint8_t)color, (uint8_t)floorColor);
  return strip.Color(red, green, blue);
}

// Builds one frame of the stars effect: every pixel runs its own twinkle cycle
// (see starsCyclesPerLoop), and in about a quarter of its cycles fades up to a
// soft white and back down on the faint blue sky.
void drawStarsFrame() {
  uint16_t loopTime = effectLoopTime();
  for (uint16_t _idx = 0; _idx < NUM_LEDS; _idx++) {
    // this pixel's cycle length and starting point, the same on every frame
    uint8_t cycleKind = effectHash(_idx) % starsCycleKinds;
    uint8_t cyclesPerLoop = starsCyclesPerLoop[cycleKind];
    uint16_t cycleStart = ((uint16_t)effectHash(_idx + 256) << 8) | effectHash(_idx + 512);
    // 16.16 fixed point: whole cycles done so far, and how far through this one
    uint32_t cycleStep = (65536UL / TIME_LOOP_UNITS) * cyclesPerLoop;
    uint32_t cyclePosition = ((uint32_t)loopTime * cycleStep) + cycleStart;
    uint16_t cycleNumber = (uint16_t)(cyclePosition >> 16);
    if (cycleNumber >= cyclesPerLoop) {
      cycleNumber -= cyclesPerLoop; // the starting point carried it past the loop's end
    }
    uint8_t cycleFraction = (uint8_t)(cyclePosition >> 8);
    // does this pixel light in this cycle?
    uint8_t cycleRoll = effectHash((_idx * 67) + (cycleNumber * 251) + 7);
    uint8_t starLevel = 0;
    if (cycleRoll >= STARS_LIT_THRESHOLD) {
      // a smooth bump, 0 at both ends of the cycle and full in the middle,
      // then narrowed so the star spends longer dim than bright
      uint16_t bump = strip.sine8((uint8_t)(cycleFraction + 192));
      // in 32 bits: the product reaches 255 * 511, past the board's 16-bit int
      uint32_t narrowedBump = (uint32_t)bump * (bump + 256);
      starLevel = (uint8_t)(narrowedBump >> 9);
    }
    uint32_t starColor = scaleColor(STARS_COLOR, starLevel);
    strip.setPixelColor(_idx, effectColorWithFloor(starColor, STARS_SKY));
  }
}

// Smooth noise along a line of random cells that repeats after cellCount
// cells: position is 8.8 fixed point (cell . fraction), the reply 0-255,
// easing from each cell's random value to the next. seed picks which line.
// auroraNoise(0x0380, 36, 0) -> halfway between cell 3's value and cell 4's
uint8_t auroraNoise(uint16_t position, uint8_t cellCount, uint16_t seed) {
  uint16_t cell = (position >> 8) % cellCount;
  uint16_t nextCell = cell + 1;
  if (nextCell >= cellCount) {
    nextCell = 0;
  }
  uint8_t fraction = (uint8_t)position;
  // eased, so the value has no kink at a cell's edge
  uint8_t eased = easeLevel(fraction);
  return mixChannel(effectHash(seed + cell), effectHash(seed + nextCell), eased);
}

// The aurora palette's color at a place round it, 0-65535 being once round.
uint32_t auroraPaletteColor(uint16_t place) {
  uint32_t scaledPlace = (uint32_t)place * auroraPaletteCount; // 16.16: stop . fraction
  uint8_t stopIndex = (uint8_t)(scaledPlace >> 16);
  uint8_t nextIndex = stopIndex + 1;
  if (nextIndex >= auroraPaletteCount) {
    nextIndex = 0;
  }
  uint8_t stopFraction = (uint8_t)(scaledPlace >> 8);
  uint32_t stopColor = strip.Color(auroraPalette[stopIndex][0], auroraPalette[stopIndex][1],
                                   auroraPalette[stopIndex][2]);
  uint32_t nextColor = strip.Color(auroraPalette[nextIndex][0], auroraPalette[nextIndex][1],
                                   auroraPalette[nextIndex][2]);
  return mixColor(stopColor, nextColor, stopFraction);
}

// Builds one frame of the aurora effect: the curtain noise, sliding one way,
// is each pixel's brightness, and the shade noise, sliding the other way, its
// color from the palette.
void drawAuroraFrame() {
  uint16_t loopTime = effectLoopTime();
  // how far each band has slid, in 8.8 cells: its whole cell count over one loop
  uint16_t curtainSlide = (uint16_t)(((uint32_t)loopTime * AURORA_CURTAIN_CELLS * 256UL) / TIME_LOOP_UNITS);
  uint16_t reverseTime = (uint16_t)(TIME_LOOP_UNITS - 1 - loopTime);
  uint16_t shadeSlide = (uint16_t)(((uint32_t)reverseTime * AURORA_SHADE_CELLS * 256UL) / TIME_LOOP_UNITS);
  for (uint16_t _idx = 0; _idx < NUM_LEDS; _idx++) {
    uint16_t curtainPosition = (_idx * AURORA_CURTAIN_SCALE) + curtainSlide;
    uint16_t shadePosition = (_idx * AURORA_SHADE_SCALE) + shadeSlide;
    uint8_t curtain = auroraNoise(curtainPosition, AURORA_CURTAIN_CELLS, 1000);
    uint8_t shade = auroraNoise(shadePosition, AURORA_SHADE_CELLS, 2000);
    // squared, so the low parts of the curtain open into dark gaps
    uint8_t curtainLevel = (uint8_t)(((uint16_t)curtain * curtain) >> 8);
    uint16_t palettePlace = (uint16_t)((uint32_t)shade * AURORA_PALETTE_REACH);
    uint32_t pixelColor = scaleColor(auroraPaletteColor(palettePlace), curtainLevel);
    strip.setPixelColor(_idx, effectColorWithFloor(pixelColor, 0));
  }
}

// A bell curve, exp(-x * x), for x in 1/2048ths (8 table steps of 256 to each
// unit): 255 at 0, 94 at 2048, 0 from the table's end on. For a shape a given
// width, x is the distance from its center in 1/16ths of a pixel times the
// width's BELL_INVERSE_WIDTH(), shifted right by 6.
// effectBell(2048) -> 94, the level one width from the center
uint8_t effectBell(uint32_t scaledDistance) {
  uint16_t tableIndex = (uint16_t)(scaledDistance >> 8);
  if (tableIndex >= effectBellCurveLast) {
    return 0;
  }
  uint8_t tableFraction = (uint8_t)scaledDistance;
  uint8_t nearValue = pgm_read_byte(&effectBellCurve[tableIndex]);
  uint8_t farValue = pgm_read_byte(&effectBellCurve[tableIndex + 1]);
  return mixChannel(nearValue, farValue, tableFraction);
}

// Adds two channel values as light, stopping at full: addChannel(200, 100) -> 255
uint8_t addChannel(uint8_t first, uint8_t second) {
  uint16_t sum = (uint16_t)first + (uint16_t)second;
  if (sum > 255) {
    return 255;
  }
  return (uint8_t)sum;
}

// Adds two packed colors channel by channel, as addChannel() does.
uint32_t addColor(uint32_t first, uint32_t second) {
  uint8_t red = addChannel((uint8_t)(first >> 16), (uint8_t)(second >> 16));
  uint8_t green = addChannel((uint8_t)(first >> 8), (uint8_t)(second >> 8));
  uint8_t blue = addChannel((uint8_t)first, (uint8_t)second);
  return strip.Color(red, green, blue);
}

// Builds one frame of the comet effect: finds which pass the loop is in and
// how far the head has come, then lights each pixel by its distance from the
// head - a bell curve round it, and behind it a tail falling away to nothing
// over COMET_TAIL_PIXELS - in the pass's color, on the dim opposite color,
// which eases over from the last pass's glow as the pass begins.
void drawCometFrame() {
  uint16_t loopTime = effectLoopTime();
  // 16.16 fixed point: the pass number, and how far through the pass
  uint32_t passStep = (65536UL / TIME_LOOP_UNITS) * COMET_PASSES_PER_LOOP;
  uint32_t passPosition = (uint32_t)loopTime * passStep;
  uint16_t passNumber = (uint16_t)(passPosition >> 16);
  uint16_t passFraction = (uint16_t)passPosition;
  uint16_t passHue = (uint16_t)(passNumber * COMET_HUE_STEP);
  uint32_t headColor = strip.ColorHSV(passHue);
  // the glow: the opposite color, eased in from the one the last pass left
  uint16_t lastPassHue = (uint16_t)(passHue - COMET_HUE_STEP);
  uint32_t glowColor = strip.ColorHSV((uint16_t)(passHue + 32768u));
  if (passFraction < COMET_BASE_TURN) {
    uint32_t lastGlowColor = strip.ColorHSV((uint16_t)(lastPassHue + 32768u));
    uint8_t turnAmount = easeLevel(spanLevel(passFraction, COMET_BASE_TURN));
    glowColor = mixColor(lastGlowColor, glowColor, turnAmount);
  }
  uint32_t baseColor = scaleColor(glowColor, COMET_BASE_SCALE);
  // the head's place, in 1/16ths of a pixel from the first pixel (negative before it)
  const uint32_t pathSixteenths = (uint32_t)(COMET_LEAD_IN_PIXELS + NUM_LEDS + COMET_LEAD_OUT_PIXELS) * 16;
  int16_t headTravel = (int16_t)(((uint32_t)passFraction * pathSixteenths) >> 16);
  int16_t headPlace = headTravel - ((int16_t)COMET_LEAD_IN_PIXELS * 16);
  const int16_t tailSixteenths = (int16_t)COMET_TAIL_PIXELS * 16;
  for (uint16_t _idx = 0; _idx < NUM_LEDS; _idx++) {
    int16_t behindHead = headPlace - ((int16_t)_idx * 16); // positive: the head has passed
    uint16_t distance;
    if (behindHead >= 0) {
      distance = (uint16_t)behindHead;
    } else {
      distance = (uint16_t)(-behindHead);
    }
    uint32_t scaledDistance = ((uint32_t)distance * COMET_HEAD_INVERSE_WIDTH) >> 6;
    uint8_t level = effectBell(scaledDistance);
    if ((behindHead > 0) && (behindHead < tailSixteenths)) {
      // the tail: full at the head, squared so it falls away quickly at first
      uint16_t tailLeft = (uint16_t)(tailSixteenths - behindHead);
      uint16_t tailLinear = (uint16_t)(((uint32_t)tailLeft * 255) / (uint16_t)tailSixteenths);
      uint8_t tailLevel = (uint8_t)((tailLinear * tailLinear) >> 8);
      if (tailLevel > level) {
        level = tailLevel;
      }
    }
    uint32_t cometColor = effectColorWithFloor(scaleColor(headColor, level), 0);
    strip.setPixelColor(_idx, addColor(cometColor, baseColor));
  }
}

// Builds one frame of the ripples effect: works out the radius, fade and color
// of the newest ring and the ones before it still on the strip, then lights
// each pixel by its distance from each ring's edge, the rings added together.
// A ring's fade is nothing at its start, eases up over RIPPLES_RISE_SIXTEENTHS
// and then falls away to nothing at RIPPLES_FADE_SIXTEENTHS.
void drawRipplesFrame() {
  uint16_t loopTime = effectLoopTime();
  // 16.16 fixed point: the newest ring's number, and how far to the next ring
  uint32_t ringStep = (65536UL / TIME_LOOP_UNITS) * RIPPLES_PER_LOOP;
  uint32_t ringPosition = (uint32_t)loopTime * ringStep;
  uint16_t newestRing = (uint16_t)(ringPosition >> 16);
  uint16_t ringFraction = (uint16_t)ringPosition;
  uint16_t ringRadius[RIPPLES_RINGS_SHOWN]; // in 1/16ths of a pixel
  uint8_t ringFade[RIPPLES_RINGS_SHOWN];    // 255 at the middle, 0 once faded out
  uint32_t ringColor[RIPPLES_RINGS_SHOWN];
  for (uint8_t age = 0; age < RIPPLES_RINGS_SHOWN; age++) {
    // rings since this one started, in 16.16: its age and the newest's fraction
    uint32_t ringProgress = ((uint32_t)age << 16) + ringFraction;
    uint16_t radius = (uint16_t)((ringProgress * RIPPLES_GROWTH_SIXTEENTHS) >> 16);
    ringRadius[age] = radius;
    ringFade[age] = 0;
    if (radius < RIPPLES_FADE_SIXTEENTHS) {
      uint16_t fadeLeft = RIPPLES_FADE_SIXTEENTHS - radius;
      uint16_t fadeLevel = (uint16_t)(((uint32_t)fadeLeft * 255) / RIPPLES_FADE_SIXTEENTHS);
      // a new ring eases up from nothing over its first pixels
      uint16_t riseLevel = easeLevel(spanLevel(radius, RIPPLES_RISE_SIXTEENTHS));
      uint16_t risenFade = fadeLevel * (riseLevel + 1); // 255 * 256 at most
      ringFade[age] = (uint8_t)(risenFade >> 8);
    }
    // the ring's number, wrapped: the rings before the loop's first are its last
    uint16_t ringNumber = (uint16_t)((newestRing + RIPPLES_PER_LOOP - age) % RIPPLES_PER_LOOP);
    ringColor[age] = strip.ColorHSV((uint16_t)(ringNumber * RIPPLES_HUE_STEP));
  }
  const uint16_t centerPlace = (uint16_t)(NUM_LEDS - 1) * 8; // the middle, in 1/16ths of a pixel
  for (uint16_t _idx = 0; _idx < NUM_LEDS; _idx++) {
    uint16_t pixelPlace = _idx * 16;
    uint16_t fromCenter;
    if (pixelPlace >= centerPlace) {
      fromCenter = pixelPlace - centerPlace;
    } else {
      fromCenter = centerPlace - pixelPlace;
    }
    uint32_t pixelColor = 0;
    for (uint8_t age = 0; age < RIPPLES_RINGS_SHOWN; age++) {
      uint16_t fromEdge;
      if (fromCenter >= ringRadius[age]) {
        fromEdge = fromCenter - ringRadius[age];
      } else {
        fromEdge = ringRadius[age] - fromCenter;
      }
      uint32_t scaledDistance = ((uint32_t)fromEdge * RIPPLES_INVERSE_WIDTH) >> 6;
      uint16_t edgeLevel = effectBell(scaledDistance);
      uint8_t ringLevel = (uint8_t)((edgeLevel * ringFade[age]) >> 8);
      pixelColor = addColor(pixelColor, scaleColor(ringColor[age], ringLevel));
    }
    strip.setPixelColor(_idx, effectColorWithFloor(pixelColor, RIPPLES_FLOOR));
  }
}

// Rolls a fresh color pair for the loading bar: a random background hue and its
// opposite on the wheel for the fill, the largest hue separation available, so
// the pair contrasts however the roll lands. The background is also dimmed by
// BAR_BACK_SCALE, since hue alone is not enough when a roll lands on two hues
// the eye reads as similarly dark.
//
// random() replays one fixed sequence unless seeded. It is seeded on first use
// rather than in setup() because the effect is started by a hub command, so the
// microsecond timer at that moment is unpredictable - at boot it would read
// nearly the same value every time.
void pickBarColors() {
  static bool barSeeded = false;
  if (barSeeded == false) {
    randomSeed(micros());
    barSeeded = true;
  }
  uint16_t backHue = (uint16_t)random(65536);
  barBackColor = scaleColor(effectHueColor(backHue), BAR_BACK_SCALE);
  barFillColor = effectHueColor((uint16_t)(backHue + 32768)); // opposite hue
}

// Builds one frame of the loading bar effect: a bar with a soft front grows
// from one end of the strip to the other over a dimmed background of the
// opposite hue, then the next pass grows from the OTHER end in a fresh random
// color pair.
//
// A pass has two parts. In the turn (BAR_TURN_PIXELS of travel) the whole
// strip, still the last bar's color, eases to the new background. Then the
// front crosses the strip, each pixel easing from background to bar as the
// BAR_EDGE_PIXELS-deep edge passes over it, until the strip is all bar - which
// is the color the next pass's turn starts from, so nothing ever jumps.
//
// The phase runs over both passes and its top half is the return pass, so the
// fill direction comes from the phase alone with no direction flag. Only the
// color re-roll needs memory, since it happens once per pass rather than once
// per frame; barLastPass provides it.
void drawLoadingBarFrame() {
  // how far through its two passes the bar is, in 1/16ths of a pixel of travel
  uint16_t barPlace = (uint16_t)(effectPhase >> 8);
  const uint16_t passSixteenths = BAR_PASS_PIXELS * 16;
  const uint16_t turnSixteenths = (uint16_t)BAR_TURN_PIXELS * 16;
  const uint16_t edgeSixteenths = (uint16_t)BAR_EDGE_PIXELS * 16;
  // pass 0 fills from pixel 0 upward, pass 1 fills from the far end downward
  uint8_t barPass = 0;
  uint16_t passPlace = barPlace;
  if (barPlace >= passSixteenths) {
    barPass = 1;
    passPlace = barPlace - passSixteenths;
  }
  if (barPass != barLastPass) {
    // a new pass: the strip shows the bar that just filled it, or nothing yet
    if (barLastPass == BAR_PASS_NONE) {
      barTurnColor = 0;
    } else {
      barTurnColor = barFillColor;
    }
    pickBarColors();
    barLastPass = barPass;
  }
  if (passPlace < turnSixteenths) {
    // the turn: the whole strip eases from the last bar to the new background
    uint8_t turnAmount = easeLevel(spanLevel(passPlace, turnSixteenths));
    uint32_t turnColor = mixColor(barTurnColor, barBackColor, turnAmount);
    for (uint16_t _idx = 0; _idx < NUM_LEDS; _idx++) {
      strip.setPixelColor(_idx, turnColor);
    }
    return;
  }
  // the fill: how far the front has come from the filling end
  uint16_t frontPlace = passPlace - turnSixteenths;
  for (uint16_t _idx = 0; _idx < NUM_LEDS; _idx++) {
    // _idx counts from the filling end, barIdx is the pixel that end maps to
    uint16_t barIdx = (barPass == 0) ? _idx : (uint16_t)(NUM_LEDS - 1 - _idx);
    uint16_t pixelPlace = _idx * 16;
    uint32_t pixelColor = barBackColor;
    if (frontPlace > pixelPlace) {
      // the front has reached this pixel: background to bar across the edge
      uint16_t pastPixel = frontPlace - pixelPlace;
      uint8_t fillLevel = spanLevel(pastPixel, edgeSixteenths);
      if (fillLevel == 255) {
        pixelColor = barFillColor;
      } else {
        pixelColor = mixColor(barBackColor, barFillColor, easeLevel(fillLevel));
      }
    }
    strip.setPixelColor(barIdx, pixelColor);
  }
}

// Mixes the frame just drawn with the picture the strip held when the effect
// was started, while the start fade runs: all of the old picture on the
// effect's first frame, none of it from EFFECT_START_FADE_MS on. It works on
// the stored pixel bytes, which already carry the brightness, so nothing is
// rounded twice.
void blendStartFade() {
  if (startFadeElapsedMs >= EFFECT_START_FADE_MS) {
    return; // the fade is over: the frame stands as drawn
  }
  uint8_t fadeAmount = easeLevel(spanLevel(startFadeElapsedMs, EFFECT_START_FADE_MS));
  uint8_t* pixelBytes = strip.getPixels();
  const uint16_t pixelByteCount = sizeof(startFadeSnapshot);
  for (uint16_t _idx = 0; _idx < pixelByteCount; _idx++) {
    pixelBytes[_idx] = mixChannel(startFadeSnapshot[_idx], pixelBytes[_idx], fadeAmount);
  }
}

// The speed and the period of an effect's phase, in 1/4096ths of its phase
// unit. Returns false, leaving both alone, for a mode that is not an effect.
// effectTiming(effectRainbow, &rate, &period) -> true, a wheel's rate and period
bool effectTiming(uint8_t mode, uint32_t* phaseRate, uint32_t* phasePeriod) {
  switch (mode) {
    case effectRainbow:
      *phaseRate = HUE_RATE(RAINBOW_HUE_STEP);
      *phasePeriod = HUE_PERIOD;
      return true;
    case effectCycle:
      *phaseRate = HUE_RATE(CYCLE_HUE_STEP);
      *phasePeriod = HUE_PERIOD;
      return true;
    case effectSweep:
      *phaseRate = PIXEL_RATE_(BAR_PIXEL_STEP);
      *phasePeriod = BAR_PERIOD;
      return true;
    case effectStars:
      *phaseRate = TIME_RATE(STARS_TIME_STEP);
      *phasePeriod = TIME_PERIOD;
      return true;
    case effectAurora:
      *phaseRate = TIME_RATE(AURORA_TIME_STEP);
      *phasePeriod = TIME_PERIOD;
      return true;
    case effectComet:
      *phaseRate = TIME_RATE(COMET_TIME_STEP);
      *phasePeriod = TIME_PERIOD;
      return true;
    case effectRipples:
      *phaseRate = TIME_RATE(RIPPLES_TIME_STEP);
      *phasePeriod = TIME_PERIOD;
      return true;
    default:
      return false;
  }
}

// True while an effect is selected and not paused, so it has frames to draw.
bool effectIsActive() {
  bool isSelected = (effectMode != effectNone);
  bool isRunning = (effectPaused == false);
  return (isSelected && isRunning);
}

// The effect startEffect() last selected, whether it runs or is paused, or
// effectNone once endEffect() selected none.
uint8_t selectedEffect() {
  return effectMode;
}

// Builds the frame the selected effect's phase sits on into the pixel buffer,
// without showing it or advancing the phase, mixed with the picture before it
// while the start fade runs. Returns false, drawing nothing, when no effect is
// selected. Drawing the same phase twice gives the same frame, which is what
// lets a brightness change repaint a paused effect.
bool drawEffectFrame() {
  switch (effectMode) {
    case effectRainbow:
      drawRainbowFrame();
      break;
    case effectCycle:
      drawColorCycleFrame();
      break;
    case effectSweep:
      drawLoadingBarFrame();
      break;
    case effectStars:
      drawStarsFrame();
      break;
    case effectAurora:
      drawAuroraFrame();
      break;
    case effectComet:
      drawCometFrame();
      break;
    case effectRipples:
      drawRipplesFrame();
      break;
    default:
      return false;
  }
  blendStartFade();
  return true;
}

// Draws the running effect's next frame into the pixel buffer when one is due
// on the shared frame clock (EFFECT_INTERVAL_MS since the last frame shown).
// Returns false, drawing nothing, when none is due or no effect is active.
// Gives the animation time the frame stands for in frameElapsedMs, which the
// caller hands to commitEffectFrame() once it has shown the frame.
bool prepareEffectFrame(unsigned long now, uint16_t* frameElapsedMs) {
  if (effectIsActive() == false) {
    return false;
  }
  // frame-rate gate (the one shared animation clock)
  unsigned long sinceLastFrame = now - lastEffectUpdate;
  if (sinceLastFrame < EFFECT_INTERVAL_MS) {
    return false;
  }
  // How much animation time this frame may represent. Frames are never exactly
  // one interval apart, so effects advance by measured elapsed time rather than
  // a fixed step, which is what keeps their speed steady. The clamp stops a long
  // suppression from being paid back as one large jump.
  const uint16_t catchupCap = (uint16_t)EFFECT_INTERVAL_MS * EFFECT_CATCHUP_FRAMES;
  if (sinceLastFrame > catchupCap) {
    *frameElapsedMs = catchupCap;
  } else {
    *frameElapsedMs = (uint16_t)sinceLastFrame;
  }
  return drawEffectFrame();
}

// Moves the running effect on after the frame prepareEffectFrame() drew was
// shown at "now": restarts the frame clock and advances the phase by the
// frame's animation time. A frame drawn but not shown is not committed, so the
// clock and phase stay put and the next pass draws the very same frame.
void commitEffectFrame(unsigned long now, uint16_t frameElapsedMs) {
  uint32_t phaseRate;
  uint32_t phasePeriod;
  if (effectTiming(effectMode, &phaseRate, &phasePeriod) == false) {
    return;
  }
  lastEffectUpdate = now; // only a frame that was actually SHOWN moves the clock
  // advance the phase by this frame's worth of travel, wrapped to the effect's
  // period (the catch-up clamp bounds this to a couple of subtractions)
  effectPhase += phaseRate * (uint32_t)frameElapsedMs;
  while (effectPhase >= phasePeriod) {
    effectPhase -= phasePeriod;
  }
  // the start fade runs on the same animation time, so it holds while frames do
  uint16_t fadeLeftMs = EFFECT_START_FADE_MS - startFadeElapsedMs;
  if (frameElapsedMs >= fadeLeftMs) {
    startFadeElapsedMs = EFFECT_START_FADE_MS;
  } else {
    startFadeElapsedMs += frameElapsedMs;
  }
}

// Selects an effect, rewinds it to the start of its animation, un-pauses it,
// and schedules the first frame to draw on the next idle service pass. What
// the strip holds now is kept, and the effect fades in over it (see
// EFFECT_START_FADE_MS).
void startEffect(uint8_t mode) {
  memcpy(startFadeSnapshot, strip.getPixels(), sizeof(startFadeSnapshot));
  startFadeElapsedMs = 0;
  effectMode = mode;
  effectPaused = false;
  effectPhase = 0;                               // begin at the effect's origin
  barLastPass = BAR_PASS_NONE;                   // loading bar re-rolls its colors
  lastEffectUpdate = millis() - EFFECT_INTERVAL_MS; // draw promptly
}

// Freezes the selected effect on the frame it shows; starting an effect again
// is what clears it.
void pauseEffect() {
  effectPaused = true;
}

// Selects no effect and clears a pause, leaving the strip as it is. Returns
// true when an effect was selected, running or paused.
bool endEffect() {
  bool effectWasSelected = (effectMode != effectNone);
  effectMode = effectNone;
  effectPaused = false;
  return effectWasSelected;
}
