/*
 * -----------------------------------------------------------
 * Bedroom Hub External - companion node for AutomateHub #1
 * Runs on an ATmega328P wired to the hub's external serial port #2. Adds
 * WS2812 strip control, bed motor control, four general-purpose inputs and two
 * general-purpose outputs, using the same framed serial protocol as
 * AutomateHub_1.
 * -----------------------------------------------------------
 *
 * v1 - 07/26/2026 - SoftwareSerial link, hello only
 * v2 - 07/26/2026 - hardware Serial (pins 0/1) link + WS2812 control
 * v3 - 07/26/2026 - back to SoftwareSerial link (RX 10 / TX 11) + WS2812 control
 * v4 - 07/26/2026 - strip lit-status query (11008) + fast effect resume
 * v5 - 07/27/2026 - brightness floor, burst-aware effect resume, trailing
 *                   terminator no longer re-arms the long holdoff
 * v6 - 07/31/2026 - theater-chase and comet effects, per-effect speed
 * v7 - 08/01/2026 - adjustable-chair motor control (non-blocking pulses,
 *                   burst extension, run-time limit + cooldown lockout,
 *                   direction settle time)
 * v8 - 08/01/2026 - motor cumulative duty-cycle limiter (leaky-bucket run
 *                   budget) + both-pins-high hardware interlock guard
 * v9 - 08/01/2026 - motor code simplified: duty bucket alone now enforces
 *                   the 60 s run cap (redundant run timer/clamp removed),
 *                   pin read-back guard dropped (GPIOs drive MOSFET gates
 *                   directly and every start passes through both-pins-low)
 * v10- 08/02/2026 - smooth hue animation: the rainbow/cycle hue now advances
 *                   from elapsed time in 1/4096-hue fixed point instead of a
 *                   fixed jump per frame, so a frame delayed or skipped by
 *                   link traffic no longer changes the animation speed. Frame
 *                   intervals lowered (speed unchanged, see the tuning notes)
 *                   for finer per-frame color steps, catch-up is clamped so a
 *                   long holdoff cannot cause a color jump, gamma is now a
 *                   compile-time option, and every effect re-checks the link
 *                   immediately before strip.show() so the raised frame rate
 *                   does not cost command responsiveness
 * v11- 08/02/2026 - LED/effect code consolidated: one global EFFECT_INTERVAL_MS
 *                   for every effect (per-effect intervals and
 *                   currentEffectInterval() dropped), a per-effect SPEED step
 *                   for all four effects including the two pattern ones, the
 *                   four separate position variables replaced by one shared
 *                   phase accumulator, and the link re-check / strip.show() /
 *                   phase advance hoisted out of the four renderers into
 *                   serviceEffects() so each exists exactly once. static_assert
 *                   guards removed - the valid range of every tuning constant
 *                   is documented instead
 * v12- 08/02/2026 - effect resume command (011007) removed; pause is now
 *                   cleared by re-issuing an effect command, which also
 *                   rewinds that effect to its origin. Command value 7 is
 *                   left unused so the rest of the map is unchanged
 * v13- 08/02/2026 - perceptual brightness: register 16's 0-255 level is now
 *                   mapped through a square-law curve (the standard integer
 *                   approximation of the eye's response) before it is applied
 *                   to the strip, so the level scales evenly in PERCEIVED
 *                   steps instead of bunching all visible change into the
 *                   bottom of the range. The commanded level itself is stored
 *                   and echoed back linearly, so the UI slider is unaffected
 * v14- 08/11/2026 - hub link moved from SoftwareSerial (RX 10 / TX 11) to the
 *                   Uno's hardware USART on pins 0/1; the SoftwareSerial
 *                   library, its port object and its pin defines are gone.
 *                   sendResponse() now ends with Serial.flush() so a reply is
 *                   still completely on the wire before the function returns,
 *                   which is what the reply-before-show ordering relies on:
 *                   HardwareSerial::print() only queues into the TX buffer,
 *                   and unlike SoftwareSerial::flush(), HardwareSerial's
 *                   flush() drains that TX buffer and does NOT touch the
 *                   receive buffer, so no queued command is discarded.
 *                   Nothing else changed - protocol, command map, effects,
 *                   power and motor logic are all untouched
 * v16- 08/11/2026 - fix: no response reached the hub when forwarded through
 *                   AutomateHub's SoftwareSerial ExtSerial2 (direct to the Pi
 *                   worked). The hub is deaf while it bit-bangs the terminator
 *                   byte it sends after each frame's '>', and the hardware
 *                   USART here answers fast enough to land inside that window,
 *                   so the reply's leading '|' was lost and the hub timed out.
 *                   The reply now waits for that terminator (REPLY_GUARD_MS
 *                   cap) before it is sent
 * v17- 08/14/2026 - color cycle: pixels are now fanned across a small hue
 *                   range (CYCLE_DITHER_SPREAD) so the strip dissolves across
 *                   an output quantization step instead of every pixel
 *                   stepping together, which is what made the orange-to-red
 *                   part of the wheel visibly jump.
 *                   Effect 7 is now a loading bar rather than a comet: a solid
 *                   bar fills the strip over a dimmed background of the
 *                   opposite hue, then restarts from the other end with a
 *                   fresh random color pair. COMET_TAIL_LEN is gone and
 *                   COMET_PIXEL_STEP / COMET_PERIOD are now BAR_PIXEL_STEP /
 *                   BAR_PERIOD; the bar ignores the staged color, so registers
 *                   12-14 now only feed the theater chase
 * v18- 08/14/2026 - stopEffect() now fades the strip out over STOP_FADE_MS
 *                   instead of leaving the last frame frozen on the pixels.
 *                   Staging all three color channels (registers 12/13/14)
 *                   fills the strip on its own; command 011002 still works but
 *                   is no longer required. Removed: command 011003 (set one
 *                   pixel), command 011010 (theater chase) and register 15
 *                   (stage pixel index), along with their effect, draw
 *                   function, pattern constants and the staged-color helper
 *                   that only the chase used. Remaining command values are
 *                   UNCHANGED - 3 and 10 are simply gaps now and reply with
 *                   the error frame, so nothing else on the hub side moves
 * v19- 08/14/2026 - removed command 011002 (fill all) and its case; staging
 *                   the three color channels is now the only path to a solid
 *                   color, and fillStripWithStagedColor() is reached only from
 *                   there. Command value 2 joins 3 and 10 as a gap that
 *                   answers with the error frame. Tidied alongside it, with no
 *                   change in behavior: fadeStripOut() now reuses scaleColor()
 *                   rather than repeating its math per channel, drops the
 *                   clearStrip() that used to rewrite an already-black strip
 *                   after the last fade step, and returns immediately when the
 *                   strip is not lit instead of writing black over black
 * v20- 08/14/2026 - fade snapshot stored as three bytes per pixel instead of a
 *                   packed 32-bit color, saving one byte per pixel of stack
 *                   (180 rather than 240 at 60 pixels) for the length of a
 *                   fade. It is repacked per pixel per step so scaleColor()
 *                   still does the scaling; no behavior change
 * v21- 08/11/2026 - fix: the fade never ran. Its abort test was linkIsBusy(),
 *                   but the fade is reached from inside decodeMessage(), where
 *                   serialMsgEnd is still set for the command being answered
 *                   and the master's terminator byte is already buffered by
 *                   waitForMasterTerminator() - so it was always true and the
 *                   fade cut to black on step 1, blanking instantly. It now
 *                   samples the pending byte count once and aborts only on
 *                   growth past it, which is what a NEW command looks like.
 *                   Command 011000 also fades a static color out now, not just
 *                   a running effect; color-to-color changes stay instant
 * v22- 12/25/2026 - general-purpose I/O in place of the Bedroom TV outlet, a
 *                   faster brightness reply and three fixes; the protocol and
 *                   the strip and motor commands are unchanged. The outlet on
 *                   port #4 is gone: its commands (11031-11034), trigger
 *                   pulse and sense reading are removed, and those values now
 *                   answer with the error frame. Port #4's two pins (D9, D10)
 *                   are general-purpose outputs instead, and ports #1 (D2, D3)
 *                   and #2 (D5, D6) are general-purpose inputs, none with a
 *                   function of its own yet: commands 11050-11054 read the
 *                   inputs, and 11061-11064 / 11071-11074 set an output
 *                   high or low, read it and toggle it. Brightness (register
 *                   16) now answers before it acts, as the other strip commands
 *                   do, and the strip status reads scan the pixel buffer
 *                   directly. Fixes: a brightness change repaints the strip
 *                   from its source (the staged color or the effect's frame)
 *                   instead of leaving the library's lossy in-place rescale,
 *                   which shifted a color's hue or blanked it after a dip to a
 *                   low level; the motor's cooldown and duty bucket are settled
 *                   while it rests, so neither can misread across a millis()
 *                   rollover; the link LED goes out when a stalled frame is
 *                   abandoned. The command map below now lists the values the
 *                   code and the API use
 * v23- 12/25/2026 - three slow effects: stars (11008), aurora (11009) and
 *                   lava (11010). They run on the shared frame clock and phase
 *                   accumulator as the others do, each drawn from its place in
 *                   a six-minute loop that closes on itself. The other
 *                   commands and effects are unchanged
 * v24- 12/25/2026 - the strip's brightness ceiling is a power limit set over
 *                   the link and kept in the EEPROM, in place of the
 *                   MAX_BRIGHTNESS / MIN_BRIGHTNESS constants: 11021 limits the
 *                   strip to 50% power, 11022 to 90%, 11023 removes the limit
 *                   (100%) and 11024 reads it back. It is 50% until one is
 *                   saved, or if the saved one cannot be read. The floor is
 *                   always 1. Every command is listed with its replies in
 *                   "BedroomHubExt Serial Command Reference.md"
 * v25- 12/28/2026 - the brightness read-back (11004) answers the level last
 *                   set whether the strip is lit or blank, where it answered 0
 *                   for a blank strip, so the level can be read and set while
 *                   the strip is off and is kept for whatever is shown next.
 *                   Whether the strip is lit is 11003's to say. The power
 *                   limit is any whole percentage from 10 to 100, set on a
 *                   register of its own (17), where it was one of three set
 *                   by 11021-11023, which now answer with the error frame;
 *                   11024 still reads it back. A limit saved before is kept.
 *                   Removed: the lava effect (11010) with its draw function
 *                   and constants. Two effects made for a strip seen only as
 *                   its glow on the floor, wide shapes in colors far apart
 *                   on the wheel: comet (11010) and ripples (11011)
 * v26- 12/29/2026 - the LED effects moved into effects.cpp / effects.h (their
 *                   constants, state, frame clock and draw functions); the
 *                   link checks and the strip write stay here, in
 *                   serviceEffects(). No effect jumps any more: a started
 *                   effect fades in over what the strip showed instead of
 *                   cutting in; the loading bar has a soft front that moves in
 *                   fractions of a pixel, and the strip eases from the full
 *                   bar to the next background instead of resetting; a ripple
 *                   ring eases up from nothing instead of appearing at full;
 *                   the comet's glow eases from one pass's color to the next
 *                   and its head starts fully off the strip. Fix: a star
 *                   blinked off halfway up and came back at half brightness,
 *                   as its level overflowed the board's 16-bit int; it now
 *                   rises to full and falls smoothly. The commands and their
 *                   replies are unchanged
 * v27- 12/29/2026 - the strip's power limit is one of two power modes in
 *                   place of a percentage: 1x for one 60-LED strip and 2x for
 *                   two wired in parallel. The brightness ceiling is worked
 *                   out from the mode, so that the LEDs draw no more than
 *                   3.75 A when every one is full white (60 mA each): 255 in
 *                   1x, where a whole strip draws 3.6 A, and 132 in 2x.
 *                   Register 17 takes 001 or 002 and 11024 answers "1" or
 *                   "2". The mode is 2x until one is saved; a percentage
 *                   saved before is not a mode and also gives 2x
 * v28- 12/30/2026 - new status command 11012: the strip's whole state in one
 *                   reply, "lit~level~shown~running" ("1~233~9~1"), so a menu
 *                   can show what the strip does from one read: whether it is
 *                   lit, the brightness level, what it was last told to show
 *                   (an effect's own command number, "c" for a solid color, 0
 *                   for nothing) and whether that effect is running or
 *                   paused. The commands that start an effect are now one
 *                   table (EFFECT_COMMANDS), which the status answers from.
 *                   Every other command and reply is unchanged
 *
 * Link: hardware UART at 9600 baud - pin 0 = RX (hub ExtSerial2 TX), pin 1 =
 * TX (hub ExtSerial2 RX). On an Uno this port is shared with the USB/bootloader
 * connection, so the hub link must be disconnected while programming. Pin 13
 * (built-in LED) lights while a frame is being received and answered.
 *
 * Protocol:
 *   Incoming (from hub):  <9,9,RRDDD>   e.g. <9,9,11001> = register 11, cmd 001
 *   Outgoing (to hub):    |message|     e.g. |Hello World|
 *
 * Command map (the hub routes registers 11-20 to this node):
 *   Reg 11: control commands
 *           000 hello                 001 LEDs off (fades out) 002 pause
 *           003 strip lit? (0/1)      004 brightness level read-back
 *           005 rainbow               006 color cycle          007 loading bar
 *           008 stars                 009 aurora               010 comet
 *           011 ripples
 *           012 strip state, "lit~level~shown~running": lit 1/0 as 003,
 *               the level as 004, shown the command number of the effect
 *               selected (5-11), "c" for a solid color or 0 for nothing,
 *               running 1 while that effect animates and 0 while it is
 *               paused or there is none ("1~233~9~1", "1~120~c~0", "0~255~0~0")
 *           024 reads the strip's power mode back ("1" is 1x, "2" is 2x;
 *               register 17 sets it)
 *           041/042/043/044 motor fwd / rev / stop / status (0=idle,1=fwd,2=rev)
 *           050 all four inputs, one digit each in the order below ("1101")
 *           051 input port #1 tip (D2)    052 input port #1 ring (D3)
 *           053 input port #2 tip (D5)    054 input port #2 ring (D6)
 *               an input reads 1 = high, 0 = low; every input has a pull-up,
 *               so it reads 1 with nothing connected and 0 when pulled to ground
 *           061/062/063/064 output port #4 tip (D9):   high / low / state / toggle
 *           071/072/073/074 output port #4 ring (D10): high / low / state / toggle
 *               high, low and toggle answer OK; state answers 1 = high, 0 = low.
 *               Both outputs start low.
 *           Every other value answers with the error frame.
 *   Reg 12: stage RED   (0-255)
 *   Reg 13: stage GREEN (0-255)
 *   Reg 14: stage BLUE  (0-255) - and paints the strip
 *           Send 12/13/14 in that order to set a solid color; it is the only
 *           way to set one. Red and green stage silently and blue paints all
 *           three at once, so the strip never shows a half-mixed color, and the
 *           fill stops (and fades out) any running effect. Keying the paint to
 *           blue also keeps it idempotent, which matters because the master
 *           retries any command it gets no reply to: a repeat simply repaints
 *           the same color instead of leaving the channels out of step.
 *   Reg 16: BRIGHTNESS level (0-255), mapped perceptually onto 1..the power
 *           mode's ceiling (register 17). Level 0 is the dimmest setting, never
 *           fully off; 11004 echoes the level back linearly.
 *   Reg 17: POWER MODE, how many 60-LED strips are wired in parallel on the
 *           output: 001 is 1x (one strip), 002 is 2x (two strips showing the
 *           same picture). The brightness ceiling is worked out from it so
 *           the LEDs never draw more than 3.75 A, even all white. Saved in
 *           the EEPROM and applied at once. 2x until one is saved. Any other
 *           value answers with the error frame and changes nothing.
 *   Replies are the OK / hello text, a status digit, or the error text.
 *
 * Effects (effects.cpp) run in the background, but a frame is only shown while
 * the link is idle, so an animation frame can never clip an incoming command -
 * the idle check is repeated after the frame is built and before it is
 * written. Every effect shares one frame clock (EFFECT_INTERVAL_MS, which sets
 * smoothness only) and one phase accumulator; each has its own <NAME>_STEP
 * constant for speed, metered against real elapsed time so irregular frames
 * never change it. A started effect fades in over what the strip showed.
 *
 * After link traffic, effect frames are held off: EFFECT_RESUME_DELAY_MS for a
 * frame that was decoded and answered, since no retry is coming, and the longer
 * EFFECT_RX_HOLDOFF_MS for anything incomplete or corrupted, so the master's
 * retry lands on a quiet link.
 */

#include <Adafruit_NeoPixel.h>
#include <EEPROM.h>
#include "effects.h" // the strip's length (NUM_LEDS) and its effects

// --- WS2812 LED strip ---
#define LED_PIN 11     // WS2812 data pin
Adafruit_NeoPixel strip(NUM_LEDS, LED_PIN, NEO_GRB + NEO_KHZ800);

// --- LED power mode (saved setting) ---
// How many NUM_LEDS strips are wired in parallel on the data pin, all showing
// the same picture: POWER_MODE_1X is one strip and POWER_MODE_2X two. The mode
// is the number of strips. It is set over the link (register 17) and kept in
// the EEPROM, so it survives the board being unplugged.
const uint8_t POWER_MODE_1X = 1;
const uint8_t POWER_MODE_2X = 2;
// The mode used until one is saved, or when the saved one cannot be read: the
// one with the lower ceiling, which is safe whichever way the strips are wired.
const uint8_t DEFAULT_POWER_MODE = POWER_MODE_2X;
// The most current all the LEDs together may draw, in milliamps.
const uint16_t STRIP_CURRENT_LIMIT_MA = 3750;
// What one WS2812B draws showing full white (20 mA a color), in milliamps.
const uint8_t LED_FULL_WHITE_CURRENT_MA = 60;
// The brightness a level of 0 maps to: never 0, which would blank the strip.
const uint8_t MIN_LED_BRIGHTNESS = 1;
// The brightness with no limit at all.
const uint8_t FULL_LED_BRIGHTNESS = 255;
// Where the mode is kept in the EEPROM: a marker byte that says a mode was
// saved, the mode, and the mode with every bit inverted. A mode is used only
// when all three agree, so a blank or corrupted EEPROM gives the default.
const int POWER_MODE_EEPROM_ADDRESS = 0;
const uint8_t POWER_MODE_EEPROM_MARKER = 0xB7;

// --- stop fade ---
// How long the strip takes to dim to black when an effect stops or the LEDs are
// switched off, and in how many steps. This is the one place the sketch holds
// the loop on purpose, so it is kept short: the reply is sent and flushed
// first, incoming bytes buffer in the USART meanwhile, and the fade cuts
// straight to black as soon as a new command appears.
//   STOP_FADE_MS valid 0..5000 (0 disables the fade - the strip blanks at once).
//   STOP_FADE_STEPS valid 2..255. Keep STOP_FADE_MS/steps at or above ~15 ms,
//   or a step is shorter than the strip write itself.
const uint16_t STOP_FADE_MS    = 800;
const uint8_t  STOP_FADE_STEPS = 20;

// --- link to the hub (hardware USART) ---
// Pin 0 = RX, pin 1 = TX. No port object is declared; the core provides
// "Serial". See the header notes on sharing this port with USB.
#define serialBaudRate 9600

// --- link activity LED ---
#define LINK_LED_PIN 13

// --- general-purpose inputs (3.5 mm ports #1 and #2) ---
// No function of their own yet: the hub reads them over the link. Each has a
// 10K pull-up on the board (port #2's are removable), and the internal pull-up
// is switched on as well, so an input never floats if one is taken off.
#define INPUT_1_TIP_PIN  2 // port #1 TIP
#define INPUT_1_RING_PIN 3 // port #1 RING
#define INPUT_2_TIP_PIN  5 // port #2 TIP
#define INPUT_2_RING_PIN 6 // port #2 RING
// the inputs in command order: 11051 reads the first, 11054 the last
const uint8_t inputPins[] = {
  INPUT_1_TIP_PIN, INPUT_1_RING_PIN, INPUT_2_TIP_PIN, INPUT_2_RING_PIN
};
const uint8_t inputCount = sizeof(inputPins) / sizeof(inputPins[0]);

// --- general-purpose outputs (3.5 mm port #4) ---
// No function of their own yet: the hub drives them over the link. Both start
// low. The ring's pin has a 10K pull-up on the board, so it reads high for the
// moment between a reset and setup() driving it low.
#define OUTPUT_4_TIP_PIN  9  // port #4 TIP
#define OUTPUT_4_RING_PIN 10 // port #4 RING
// the outputs in command order: 1106x is the first, 1107x the second
const uint8_t outputPins[] = { OUTPUT_4_TIP_PIN, OUTPUT_4_RING_PIN };
const uint8_t outputCount = sizeof(outputPins) / sizeof(outputPins[0]);

// --- bed motor control I/O (outputs, 3.5 mm port #3) ---
// Port #3's two pins are outputs like port #4's, but these have a function:
// they are the two active-high inputs of the existing bed motor driver. 5V
// runs the motor in that direction, 0V stops it. The state machine guarantees
// the two pins are never high at the same time, so they are driven only by the
// motor commands (1104x), never by the general-purpose output commands.
#define OUTPUT_3_TIP_PIN  8 // port #3 TIP
#define OUTPUT_3_RING_PIN 7 // port #3 RING
#define MOTOR_FWD_PIN OUTPUT_3_TIP_PIN  // 5V = motor runs forward
#define MOTOR_REV_PIN OUTPUT_3_RING_PIN // 5V = motor runs in reverse

// --- bed motor tuning constants ---
// A command starts a pulse of MOTOR_PULSE_MS. Repeating the same direction
// while running pushes the stop deadline back out to now + MOTOR_PULSE_MS, so a
// burst of commands keeps the motor moving and the run tracks how long they
// keep arriving (velocity control); it always stops MOTOR_PULSE_MS after the
// last one. After any stop the motor must idle for MOTOR_SETTLE_MS before
// starting in the opposite direction.
//
// Run time is metered by a leaky bucket: each millisecond of running fills it
// by 1 ms, each MOTOR_DUTY_REST_RATIO ms of rest drains 1 ms, capping the
// sustained duty cycle near 1/(ratio+1) - 9 allows ~10%, typical for linear
// actuators (raise it for a lower-duty motor). Since the bucket fills as fast
// as the motor runs, its size is also the longest possible single run, so no
// separate run timer is needed. A command is refused (BHE: COOLDOWN) unless the
// bucket has room for one minimum pulse; if it fills mid-run the motor is
// force-stopped and run commands are locked out for MOTOR_LOCKOUT_MS.
const uint16_t MOTOR_PULSE_MS       = 1200;    // minimum pulse / per-command run time
const uint16_t MOTOR_SETTLE_MS      = 1500;    // required off-time before reversing direction
const unsigned long MOTOR_DUTY_BUDGET_MS = 60000UL; // bucket size: max total AND max single run (1 minute)
const uint8_t MOTOR_DUTY_REST_RATIO = 9;            // ms of rest that drain 1 ms of run time
const unsigned long MOTOR_LOCKOUT_MS  = 300000UL;   // cooldown after filling the bucket (5 minutes)

// --- bed motor state (all transitions handled non-blocking in serviceMotor) ---
const uint8_t motorIdle = 0; // also used as "no previous direction" at boot
const uint8_t motorFwd  = 1;
const uint8_t motorRev  = 2;
uint8_t motorDirection = motorIdle;     // direction currently driven (idle = pins low)
uint8_t motorLastDirection = motorIdle; // direction of the previous run (for the settle rule)
unsigned long motorStopAt = 0;          // millis() deadline when the current run ends
unsigned long motorLastStop = 0;        // millis() when the motor last stopped (settle timer)
unsigned long motorLockoutUntil = 0;    // millis() deadline when the cooldown lockout ends
unsigned long motorDutyUsedMs = 0;      // leaky bucket: accumulated run time not yet drained
unsigned long motorDutyLastUpdate = 0;  // millis() up to which the bucket has been accounted
bool motorLockedOut = false;            // true while the cooldown lockout is active

// --- protocol constants (match AutomateHub_1) ---
const char nullTrm = '\0';
const uint8_t maxMessage = 32;
const uint8_t cmdRegLen = 2; // register field length (2 digits)
const uint8_t cmdDatLen = 3; // data field length (3 digits)
const char serialDataStart = '<';
const char serialDataEnd = '>';
const char respDelimiter = '|';

// --- register map (which command register does what) ---
const uint8_t regControl           = 11; // general commands
const uint8_t regStageRed          = 12; // stage red channel
const uint8_t regStageGreen        = 13; // stage green channel
const uint8_t regStageBlue         = 14; // stage blue channel
const uint8_t regBrightness        = 16; // set overall brightness
const uint8_t regPowerMode         = 17; // set the strip's power mode (1 = 1x, 2 = 2x)

// --- control-register (11) command values ---
const uint16_t ctrlAbout           = 0; // reply with the hello message
const uint16_t ctrlStopLeds        = 1; // clear the strip (stops any effect)
const uint16_t ctrlPauseLeds       = 2; // pause the running effect (freeze, do not clear)
const uint16_t ctrlStatusLeds      = 3; // report whether the strip is lit or blank
const uint16_t ctrlBrightnessLeds  = 4; // show current brightness level
const uint16_t ctrlRainbow         = 5; // start the rainbow effect
const uint16_t ctrlCycle           = 6; // start the color-cycle effect
const uint16_t ctrlSweep           = 7; // start the loading bar effect
const uint16_t ctrlStars           = 8; // start the stars effect
const uint16_t ctrlAurora          = 9; // start the aurora effect
const uint16_t ctrlComet           = 10; // start the comet effect
const uint16_t ctrlRipples         = 11; // start the ripples effect
const uint16_t ctrlStripState      = 12; // report lit, level, what is shown and whether it runs
const uint16_t ctrlPowerModeRead   = 24; // report the strip's power mode (1 = 1x, 2 = 2x)
const uint16_t ctrlMotorFwd        = 41; // run the bed motor forward (repeat to extend)
const uint16_t ctrlMotorRev        = 42; // run the bed motor in reverse (repeat to extend)
const uint16_t ctrlMotorStop       = 43; // stop the bed motor immediately (always allowed)
const uint16_t ctrlMotorStatus     = 44; // report motor state (0=idle, 1=fwd, 2=rev)
const uint16_t ctrlInputsAll       = 50; // report every input, one digit each
const uint16_t ctrlInputFirst      = 51; // report the first input; the others follow (52, 53, 54)
// Each output has a block of ten values starting at its own ctrlOutputFirst
// plus ten times its place in outputPins (61-64 the first, 71-74 the second);
// the value's place in the block is the action.
const uint16_t ctrlOutputFirst     = 61; // first output's first action
const uint8_t ctrlOutputBlockSize  = 10; // values from one output's block to the next
const uint8_t outputActionHigh     = 0;  // 061 / 071: drive the output high
const uint8_t outputActionLow      = 1;  // 062 / 072: drive the output low
const uint8_t outputActionState    = 2;  // 063 / 073: report the output's state
const uint8_t outputActionToggle   = 3;  // 064 / 074: invert the output's state

// --- reply strings ---
const char aboutMessage[]          = "BHE: by Ben Provenzano III";
const char okMessage[]             = "BHE: OK";
const char errorMessage[]          = "BHE: ERROR!"; // unrecognized register/command or out-of-range value
const char motorWaitMessage[]      = "BHE: WAIT";    // motor must settle before reversing
const char motorCoolMessage[]      = "BHE: COOLDOWN"; // motor commands locked out (cooldown)
const char powerStateOff[]         = "0"; // status reply: off / idle / low
const char powerStateOn[]          = "1"; // status reply: on / forward / high
const char motorStateRev[]         = "2"; // motor status reply: running in reverse
const char stripStateDelimiter[]   = "~"; // between the fields of the strip state reply
const char stripShownColor[]       = "c"; // strip state reply: a solid color is shown
const char stripShownNothing[]     = "0"; // strip state reply: nothing is shown (off)
// room for the longest strip state reply, "1~255~11~1", and its terminator
const uint8_t STRIP_STATE_TEXT_SIZE = 12;

// --- effect commands ---
// The control command that starts each effect. handleControlCommand() starts
// an effect from it, and the strip state (012) answers the selected effect as
// its command number.
struct EffectCommand {
  uint16_t command; // the control-register value: ctrlAurora
  uint8_t effect;   // the effect it starts: effectAurora
};
const EffectCommand EFFECT_COMMANDS[] = {
  { ctrlRainbow, effectRainbow },
  { ctrlCycle,   effectCycle },
  { ctrlSweep,   effectSweep },
  { ctrlStars,   effectStars },
  { ctrlAurora,  effectAurora },
  { ctrlComet,   effectComet },
  { ctrlRipples, effectRipples }
};
const uint8_t EFFECT_COMMAND_COUNT = sizeof(EFFECT_COMMANDS) / sizeof(EFFECT_COMMANDS[0]);

// --- staged LED state (loaded across commands, then applied) ---
uint8_t stagedRed = 0;
uint8_t stagedGreen = 0;
uint8_t stagedBlue = 0;
uint8_t powerMode = DEFAULT_POWER_MODE;     // the mode in use, loaded in setup()
uint8_t ledBrightness = MIN_LED_BRIGHTNESS; // scaled brightness actually sent to the strip,
                                            // set in setup() once the mode is loaded
uint8_t ledBrightnessLevel = 255;       // last 0-255 level commanded on register 16, kept
                                        // linear so the UI slider can be read straight
                                        // back (the perceptual curve is one-way lossy)

// True while the strip shows the staged color (a solid fill), so a brightness
// change can repaint it. An effect or a blank strip clears it.
bool staticColorShown = false;

// --- link recovery tuning ---
// Effect frames stay suppressed until effectHoldoffUntil. Raw link traffic
// pushes that deadline out by EFFECT_RX_HOLDOFF_MS, so a command clipped by a
// strip write silences the animation and the master's retry lands on a clean
// link. A frame that was decoded and answered will not be retried, so it holds
// off only for EFFECT_RESUME_DELAY_MS - long enough to bridge the gap between
// rapid-fire commands (back-to-back ztermcom calls land 20-50 ms apart) so a
// burst keeps the animation paused until it finishes, short enough that an
// effect appears to start at once. That delay is also how long an effect takes
// to visibly start: lower it for a snappier start, raise it if a burst is ever
// spaced wider.
const uint16_t EFFECT_RX_HOLDOFF_MS = 1000;
const uint16_t EFFECT_RESUME_DELAY_MS = 250;
// A partial frame idle this long lost its terminator to a corrupted byte (a
// whole command takes ~11 ms at 9600 baud), so it is abandoned rather than
// allowed to absorb the retry that follows.
const uint16_t FRAME_ABANDON_MS = 100;
// The master sends one terminator byte straight after each frame's '>'. The
// AutomateHub bit-bangs that byte on SoftwareSerial, which disables interrupts
// for its whole duration (~1 ms at 9600) and is deaf until it finishes. This
// port receives it in hardware, in the background, so a reply sent the instant
// the '>' decodes would start inside that deaf window and lose its leading '|',
// and the hub would time out waiting for a response. The reply is therefore
// held until the terminator lands, or this long if a master sends none at all
// (a direct connection to the Pi, for example).
const uint16_t REPLY_GUARD_MS = 5;
unsigned long lastRxActivity = 0;     // millis() of the last received byte
unsigned long effectHoldoffUntil = 0; // effects stay suppressed until this millis()
// Set after an answered frame so the hub's trailing terminator byte is not
// mistaken for fresh traffic and made to re-arm the long holdoff.
bool expectTrailingByte = false;

// --- receive buffer and reader state ---
char serialMessageIn[maxMessage + 1];
uint16_t serialCurPos = 0;
bool serialReading = 0;
bool serialMsgEnd = 0;

///////////////////////////////////////

// Arduino entry point: opens the hub link, configures the general-purpose
// inputs and outputs and the motor I/O, blanks the strip and clears the receive buffer. The hardware port receives on
// interrupt from the moment it is opened, so nothing has to be told to listen.
void setup() {
  pinMode(LINK_LED_PIN, OUTPUT);
  digitalWrite(LINK_LED_PIN, HIGH);
  // start serial
  Serial.begin(serialBaudRate);
  // general-purpose inputs, pulled up
  for (uint8_t _idx = 0; _idx < inputCount; _idx++) {
    pinMode(inputPins[_idx], INPUT_PULLUP);
  }
  // general-purpose outputs, low: the level is set before the pin becomes an
  // output, so it is never driven high on the way
  for (uint8_t _idx = 0; _idx < outputCount; _idx++) {
    digitalWrite(outputPins[_idx], LOW);
    pinMode(outputPins[_idx], OUTPUT);
  }
  // both direction lines low before and after they become outputs, so the
  // motor can never twitch at boot
  digitalWrite(MOTOR_FWD_PIN, LOW);
  digitalWrite(MOTOR_REV_PIN, LOW);
  pinMode(MOTOR_FWD_PIN, OUTPUT);
  pinMode(MOTOR_REV_PIN, OUTPUT);
  strip.begin();
  // the saved power mode decides how bright the starting level (255) is
  powerMode = loadPowerMode();
  ledBrightness = brightnessForLevel(ledBrightnessLevel);
  strip.setBrightness(ledBrightness);
  strip.clear();
  strip.show();
  serialMessageIn[0] = nullTrm;
  delay(1000);
  digitalWrite(LINK_LED_PIN, LOW);
}

// Services the hub link first so incoming bytes are handled promptly, then the
// motor deadlines (millis() comparisons only, so a running motor never delays
// the link), then any running effect - which draws only while the link is
// idle, so a frame can never overlap an incoming command.
void loop() {
  serviceSerial();
  serviceMotor();
  serviceEffects();
}

// Reads framed commands from the link one character at a time and decodes a
// frame once it completes. Every received byte stamps lastRxActivity and arms
// the long effect holdoff (a retry may be coming), except the terminator byte
// trailing an answered frame. A partial frame stalled for FRAME_ABANDON_MS lost
// its terminator to a corrupted byte and is abandoned, so a retry decodes
// cleanly instead of being appended to stale data. The built-in LED is lit for
// the whole transaction.
void serviceSerial() {
  if (serialMsgEnd == 0) {
    // still collecting a message
    if (Serial.available()) {
      char incomingChar = Serial.read();
      lastRxActivity = millis();
      // the byte following an answered frame is the hub's terminator: expected
      // noise, so it must not arm the long holdoff. A frame start never is.
      bool isExpectedTerminator = expectTrailingByte && (incomingChar != serialDataStart);
      expectTrailingByte = false;
      if (isExpectedTerminator == false) {
        effectHoldoffUntil = lastRxActivity + EFFECT_RX_HOLDOFF_MS;
      }
      readSerialData(incomingChar, serialDataStart, serialDataEnd);
    } else if (serialReading == 1) {
      digitalWrite(LINK_LED_PIN, HIGH);
      // mid-frame with no new data: abandon the frame if it has stalled
      if ((millis() - lastRxActivity) > FRAME_ABANDON_MS) {
        serialReading = 0;
        serialCurPos = 0;
        serialMessageIn[0] = nullTrm;
        digitalWrite(LINK_LED_PIN, LOW); // no transaction is under way any more
      }
    }
  } else {
    // Wait for the master's terminator byte before replying, giving up after
    // REPLY_GUARD_MS (see that constant for why replying sooner loses the reply
    // on a SoftwareSerial master). The byte is only waited for, never consumed -
    // expectTrailingByte swallows it on the next service pass.
    unsigned long guardStart = millis();
    while ((Serial.available() == 0) &&
          ((millis() - guardStart) < REPLY_GUARD_MS)) {
      ; // spin: nothing else may run here, the reply is the next thing out
    }
    // a full frame has arrived -> decode and act on it
    decodeMessage();
    // the frame was decoded and answered, so the master will not retry it:
    // resume effects after the burst window and ignore the hub's terminator
    expectTrailingByte = true;
    effectHoldoffUntil = millis() + EFFECT_RESUME_DELAY_MS;
    // clear for the next message
    serialMessageIn[0] = nullTrm;
    serialMsgEnd = 0;
    digitalWrite(LINK_LED_PIN, LOW);
  }
}

// Shows the running effect's next frame when one is due, at most one per call.
// Runs only when an effect is active, not paused, and the link is completely
// idle. That is what keeps effects clear of commands: strip.show() disables
// interrupts, stalling the USART receive interrupt, so a frame is never written
// while a command could be in flight.
//
// The effects themselves are in effects.cpp, which draws the frame into the
// pixel buffer and keeps the frame clock and the phase; the link checks and the
// strip write stay here, so an effect never needs to know about the link.
void serviceEffects() {
  // nothing to draw if no effect is running or it is paused (frozen)
  if (effectIsActive() == false) {
    return;
  }
  // never drive the strip while a command is arriving or already queued
  if (linkIsBusy()) {
    return;
  }
  // hold off until the link has settled (see the link recovery tuning notes).
  // The signed cast keeps the comparison correct across millis() rollover.
  unsigned long now = millis();
  if ((long)(now - effectHoldoffUntil) < 0) {
    return;
  }
  // build the frame, if one is due on the effects' frame clock
  uint16_t frameElapsedMs = 0;
  bool isFrameDrawn = prepareEffectFrame(now, &frameElapsedMs);
  if (isFrameDrawn == false) {
    return;
  }
  // Building a frame takes real time, so re-check the link: a byte that arrived
  // meanwhile would be clipped by the interrupts-off strip write. Deferring
  // costs nothing - the frame is not committed, so the clock and phase do not
  // move and the next idle pass shows the very same frame.
  if (linkIsBusy()) {
    return;
  }
  strip.show();
  commitEffectFrame(now, frameElapsedMs);
}

// Starts an effect from its beginning in place of whatever the strip shows;
// its first frame is drawn by serviceEffects() once the link is idle.
// showEffect(effectRainbow)
void showEffect(uint8_t mode) {
  staticColorShown = false; // the effect owns the strip now
  startEffect(mode);
}

// Stops any running animation and fades what it left on the strip to black,
// ending blanked. A fill following a stop therefore reads as the old animation
// dimming away before the new color appears. The fade runs only if an effect
// was actually running, so replacing one static color with another changes over
// immediately.
void stopEffect() {
  bool effectWasRunning = endEffect();
  if (effectWasRunning) {
    fadeStripOut();
  }
}

// Dims the strip's contents to black in STOP_FADE_STEPS even steps, ending
// blank on every path.
//
// The pixels are snapshotted first and every step scales from that snapshot,
// never from the previous step: rescaling the live buffer compounds its
// rounding, dragging the low end to black early and turning the last third of
// the fade into a hard cut. setBrightness() is avoided for the same reason - it
// rescales the pixel buffer in place, and setBrightness(0) zeroes it
// permanently. Scaling from the snapshot keeps every step an unrounded fraction
// of the original, and never touches the brightness the user set.
//
// The snapshot is three bytes per pixel rather than packed 32-bit colors, whose
// top byte would always be empty here: 180 bytes of stack instead of 240 at 60
// pixels, held only for the length of the fade.
void fadeStripOut() {
  staticColorShown = false; // every path below ends on a blank strip
  if (isStripLit() == false) {
    return; // already blank: nothing to dim and nothing to rewrite
  }
  if (STOP_FADE_MS == 0) {
    clearStrip(); // fade disabled: blank instantly
    return;
  }
  // getPixelColor() divides the display brightness back out, so the fade works
  // in staged-color space and setPixelColor() re-applies it on the way out.
  uint8_t fadeSnapshot[NUM_LEDS][3];
  for (uint16_t _idx = 0; _idx < NUM_LEDS; _idx++) {
    uint32_t pixelColor = strip.getPixelColor(_idx);
    fadeSnapshot[_idx][0] = (uint8_t)(pixelColor >> 16); // red
    fadeSnapshot[_idx][1] = (uint8_t)(pixelColor >> 8);  // green
    fadeSnapshot[_idx][2] = (uint8_t)pixelColor;         // blue
  }
  // Abort test for the loop below. linkIsBusy() cannot be used: this fade runs
  // from inside decodeMessage(), where serialMsgEnd is still set for the command
  // being answered and the master's terminator byte is already buffered, so it
  // is always true here and would kill the fade on its first step. Only traffic
  // arriving AFTER the fade starts matters, so the pending byte count is sampled
  // once and growth past it counts as a new command. serialReading cannot change
  // meanwhile, since the link is not serviced during the fade.
  int linkPendingAtStart = Serial.available();
  const uint16_t fadeStepMs = STOP_FADE_MS / STOP_FADE_STEPS;
  for (uint8_t _step = 1; _step <= STOP_FADE_STEPS; _step++) {
    // a NEW command arriving mid-fade wins: cut to black and let it be serviced
    if (Serial.available() > linkPendingAtStart) {
      clearStrip();
      return;
    }
    // full brightness before the first step, exactly black on the last one
    uint8_t fadeScale = (uint8_t)(255 - (((uint32_t)_step * 255) / STOP_FADE_STEPS));
    for (uint16_t _idx = 0; _idx < NUM_LEDS; _idx++) {
      // repack for scaleColor() so its scaling rule is shared rather than
      // copied into this loop
      uint32_t snapshotColor = ((uint32_t)fadeSnapshot[_idx][0] << 16) |
                               ((uint32_t)fadeSnapshot[_idx][1] << 8) |
                               (uint32_t)fadeSnapshot[_idx][2];
      strip.setPixelColor(_idx, scaleColor(snapshotColor, fadeScale));
    }
    strip.show();
    // Hold the step without delay(): serviceMotor() enforces the motor's run
    // and duty deadlines, and a blocking delay would let a motor overrun its
    // stop time by most of the fade. The link cannot be serviced from inside a
    // half-drawn fade, but bytes buffer in the USART and the check above cuts
    // the fade short on the next step.
    waitServicingMotor(fadeStepMs);
  }
  // the last step scaled by 0, so the strip already shows black - a
  // clearStrip() here would only rewrite it
}

// Holds the loop for the given time while still enforcing the motor's run and
// duty deadlines, which a plain delay() would let it overrun: used where the
// sketch waits on purpose (a fade step). The link is not serviced meanwhile;
// its bytes buffer in the USART.
void waitServicingMotor(uint16_t waitMs) {
  unsigned long waitStarted = millis();
  while ((millis() - waitStarted) < waitMs) {
    serviceMotor();
  }
}

// True while the link has traffic in flight: a frame being received, a decoded
// frame waiting to be answered, or a byte already sitting in the RX buffer.
bool linkIsBusy() {
  return (serialReading || serialMsgEnd || Serial.available());
}

// Character-by-character framed reader: waits for startInd, buffers characters
// into serialMessageIn (overflow-safe), and sets serialMsgEnd on endInd. A
// startInd received mid-frame restarts the frame, since the payload never
// contains '<': if a terminator was lost to a corrupted byte, the master's retry
// begins a clean message instead of being appended to the stale one.
void readSerialData(char rc, char startInd, char endInd) {
  if (serialReading == 1) {
    // end-of-reading
    if (rc == endInd) {
      // terminate the string
      serialMessageIn[serialCurPos] = nullTrm;
      serialReading = 0;
      serialCurPos = 0;
      serialMsgEnd = 1;
    } else if (rc == startInd) {
      // new frame beginning mid-read -> discard the stale partial frame
      serialCurPos = 0;
    } else {
      // store characters in buffer
      serialMessageIn[serialCurPos] = rc;
      serialCurPos++;
      // prevent overflow
      if (serialCurPos >= maxMessage) {
        serialCurPos = maxMessage - 1;
      }
    }
  } else {
    // start reading
    if (rc == startInd) {
      serialReading = 1;
      serialCurPos = 0;
      serialMsgEnd = 0;
    }
  }
}

// Validates and decodes a received "9,9,RRDDD" message: confirms the delimiter
// count and the leading "9" prefix, then passes the position of the numeric
// payload to processCmdData(). Malformed input is answered with an error frame
// so the hub never has to wait out its response timeout.
void decodeMessage() {
  const char fieldDelimiter = ',';
  // count field delimiters
  uint8_t delimiterCount = 0;
  for (uint8_t _idx = 0; _idx < maxMessage; _idx++) {
    char _vchr = serialMessageIn[_idx];
    if (_vchr == nullTrm) {
      break;
    }
    if (_vchr == fieldDelimiter) {
      delimiterCount++;
    }
  }
  if (delimiterCount < 2) {
    sendResponse(errorMessage);
    return;
  }
  // find the first delimiter position (end of the prefix field)
  uint8_t firstDelimPos = 0;
  for (uint8_t _idx = 0; _idx < maxMessage; _idx++) {
    char _vchr = serialMessageIn[_idx];
    if (_vchr == nullTrm) {
      break;
    }
    if (_vchr == fieldDelimiter) {
      firstDelimPos = _idx;
      break;
    }
  }
  // read the prefix field into a small buffer
  char prefixBuffer[11]; // matches the hub's 10-char prefix limit + terminator
  uint8_t prefixLen = 0;
  for (uint8_t _idx = 0; _idx < firstDelimPos; _idx++) {
    if (prefixLen >= 10) {
      break;
    }
    prefixBuffer[prefixLen] = serialMessageIn[_idx];
    prefixLen++;
  }
  prefixBuffer[prefixLen] = nullTrm;
  uint8_t prefixValue = atoi(prefixBuffer);
  // find the second delimiter position (payload begins right after it)
  uint8_t delimSeen = 0;
  uint8_t secondDelimPos = 0;
  for (uint8_t _idx = 0; _idx < maxMessage; _idx++) {
    char _vchr = serialMessageIn[_idx];
    if (_vchr == nullTrm) {
      break;
    }
    if (_vchr == fieldDelimiter) {
      if (delimSeen == 1) {
        secondDelimPos = _idx;
        break;
      }
      delimSeen++;
    }
  }
  // validate the prefix and process the command payload
  if (prefixValue == 9) {
    processCmdData(secondDelimPos + 1);
  } else {
    sendResponse(errorMessage); // bad prefix
  }
}

// Extracts the fixed-length control code at messageStart, splits it into the
// 2-digit register and 3-digit data fields, and hands the pair to
// handleCommand().
void processCmdData(uint8_t messageStart) {
  uint8_t _numcnt = 0;
  uint8_t _cmdlen = cmdRegLen + cmdDatLen;
  char _cmdarr[_cmdlen + 1];
  // extract the control code digits from the message
  for (uint8_t _idx = messageStart; _idx < maxMessage; _idx++) {
    char _curchar = serialMessageIn[_idx];
    if (_curchar == nullTrm) {
      break;
    }
    if (isDigit(_curchar) && _numcnt < _cmdlen) {
      _cmdarr[_numcnt] = _curchar;
      _numcnt++;
    }
  }
  _cmdarr[_numcnt] = nullTrm;
  // validate control code length
  if (_numcnt != _cmdlen) {
    sendResponse(errorMessage); // wrong length
    return;
  }
  // extract register select (first cmdRegLen digits)
  char _regarr[cmdRegLen + 1];
  uint8_t _regidx = 0;
  for (uint8_t _idx = 0; _idx < cmdRegLen; _idx++) {
    _regarr[_regidx] = _cmdarr[_idx];
    _regidx++;
  }
  _regarr[_regidx] = nullTrm;
  uint8_t messageRegister = atoi(_regarr);
  // extract control data (remaining cmdDatLen digits, starting after register)
  char _datarr[cmdDatLen + 1];
  uint8_t _dataidx = 0;
  for (uint8_t _idx = cmdRegLen; _idx < _cmdlen; _idx++) {
    _datarr[_dataidx] = _cmdarr[_idx];
    _dataidx++;
  }
  _datarr[_dataidx] = nullTrm;
  uint16_t messageData = atoi(_datarr);
  // act on the decoded register/command
  handleCommand(messageRegister, messageData);
}

// Dispatches a decoded register/command pair: register 11 carries every control
// command, 12-14 the color channels, 16 the brightness and 17 the strip's
// power mode. Unknown registers
// and out-of-range values reply with the error frame.
void handleCommand(uint8_t messageRegister, uint16_t messageData) {
  switch (messageRegister) {
    case regControl:
      handleControlCommand(messageData);
      break;
    case regStageRed:
      if (messageData <= 255) {
        stageColorChannel((uint8_t)messageData, &stagedRed);
      } else {
        sendResponse(errorMessage);
      }
      break;
    case regStageGreen:
      if (messageData <= 255) {
        stageColorChannel((uint8_t)messageData, &stagedGreen);
      } else {
        sendResponse(errorMessage);
      }
      break;
    case regStageBlue:
      if (messageData <= 255) {
        applyStagedColor((uint8_t)messageData); // blue paints the strip
      } else {
        sendResponse(errorMessage);
      }
      break;
    case regBrightness:
      if (messageData <= 255) {
        // reply first, like the other LED commands: the strip write that
        // follows turns interrupts off
        sendResponse(okMessage);
        setBrightnessLevel((uint8_t)messageData);
      } else {
        sendResponse(errorMessage);
      }
      break;
    case regPowerMode:
      if (isPowerMode(messageData)) {
        // reply first, like the other LED commands: the EEPROM write and the
        // strip write that follow take a few milliseconds
        sendResponse(okMessage);
        setPowerMode((uint8_t)messageData);
      } else {
        sendResponse(errorMessage);
      }
      break;
    default:
      sendResponse(errorMessage);
      break;
  }
}

// Stages one color channel and answers the master, applying nothing. Red and
// green use this; blue paints the strip (below).
void stageColorChannel(uint8_t channelValue, uint8_t* channelTarget) {
  *channelTarget = channelValue;
  sendResponse(okMessage);
}

// Stages blue - the last channel a color set sends - then answers the master and
// paints the strip with all three staged channels. A color set MUST therefore
// end with blue; red and green alone stage without painting.
//
// Blue is the trigger rather than "all three staged since the last fill"
// because the master retries any command it gets no reply to, so a channel can
// arrive twice or go missing. Counting channels leaves that bookkeeping one out
// of step for good, and the next color set then fills early, mixing two new
// channels with one stale one. Keying the fill to blue holds no state to fall
// out of step: a duplicate repaints the same color, and a dropped command costs
// at most one stale fill that the next set corrects.
//
// The reply goes out before the strip is touched, like the other LED commands:
// show() disables interrupts and would stretch the gaps between the reply's
// bytes. sendResponse() flushes, so the reply is fully on the wire by then.
void applyStagedColor(uint8_t blueValue) {
  stagedBlue = blueValue;
  sendResponse(okMessage);
  stopEffect(); // a running effect fades out first, then the color appears
  fillStripWithStagedColor();
}

// Handles the register 11 command values: hello, LEDs off, the background
// effects (EFFECT_COMMANDS), pause, the strip status, brightness and whole
// state read-backs, and the motor commands; anything else falls through to
// handleIoCommand(). The reply is
// sent before any strip update, because show() disables interrupts to bit-bang
// the strip and would stretch the gaps between the reply's bytes. Effect start
// and pause only set state - their frames are drawn later by serviceEffects()
// while the link is idle.
void handleControlCommand(uint16_t messageData) {
  uint8_t commandedEffect = effectForCommand(messageData);
  if (commandedEffect != effectNone) {
    sendResponse(okMessage);
    showEffect(commandedEffect);
    return;
  }
  switch (messageData) {
    case ctrlAbout:
      sendResponse(aboutMessage);
      break;
    case ctrlStopLeds:
      sendResponse(okMessage);
      stopEffect();
      fadeStripOut(); // fades a static color out too; a no-op after an effect
                      // fade, which has already left the strip blank
      break;
    case ctrlPauseLeds:
      pauseEffect();
      sendResponse(okMessage);
      break;
    case ctrlStatusLeds:
      if (isStripLit()) {
        sendResponse(powerStateOn);
      } else {
        sendResponse(powerStateOff);
      }
      break;
    case ctrlBrightnessLeds: {
      // the level is answered lit or blank, as it is kept for what is shown next
      char brightnessText[4];
      itoa(showLedsBrightness(), brightnessText, 10);
      sendResponse(brightnessText);
      break;
    }
    case ctrlStripState:
      sendStripState();
      break;
    case ctrlMotorFwd:
      handleMotorRunCommand(motorFwd);
      break;
    case ctrlMotorRev:
      handleMotorRunCommand(motorRev);
      break;
    case ctrlMotorStop:
      stopMotor(millis());
      sendResponse(okMessage);
      break;
    case ctrlMotorStatus:
      switch (motorDirection) {
        case motorFwd:
          sendResponse(powerStateOn);  // "1" = running forward
          break;
        case motorRev:
          sendResponse(motorStateRev); // "2" = running in reverse
          break;
        default:
          sendResponse(powerStateOff); // "0" = idle
          break;
      }
      break;
    default:
      handleIoCommand(messageData);
      break;
  }
}

// Handles the strip's power mode read-back (024; register 17 sets it) and
// the general-purpose I/O commands: 050 every input, 051-054 one input,
// 061-064 and 071-074 one output. Any other value is rejected here, which is
// what makes unused register 11 values answer with the error frame.
void handleIoCommand(uint16_t messageData) {
  if (messageData == ctrlPowerModeRead) {
    char modeText[4];
    itoa(powerMode, modeText, 10);
    sendResponse(modeText);
    return;
  }
  if (messageData == ctrlInputsAll) {
    sendAllInputStates();
    return;
  }
  uint16_t inputCommandEnd = ctrlInputFirst + inputCount; // one past the last input's value
  if ((messageData >= ctrlInputFirst) && (messageData < inputCommandEnd)) {
    uint8_t inputIndex = (uint8_t)(messageData - ctrlInputFirst);
    sendPinState(inputPins[inputIndex]);
    return;
  }
  uint16_t outputCommandEnd = ctrlOutputFirst + ((uint16_t)outputCount * ctrlOutputBlockSize);
  if ((messageData >= ctrlOutputFirst) && (messageData < outputCommandEnd)) {
    // 061 -> output 0, action 0;  074 -> output 1, action 3
    uint16_t commandOffset = messageData - ctrlOutputFirst;
    uint8_t outputIndex = (uint8_t)(commandOffset / ctrlOutputBlockSize);
    uint8_t outputAction = (uint8_t)(commandOffset % ctrlOutputBlockSize);
    handleOutputCommand(outputPins[outputIndex], outputAction);
    return;
  }
  sendResponse(errorMessage);
}

// Replies with the state of every input as one digit each, in inputPins order:
// "1101" = port #1 tip high, port #1 ring high, port #2 tip low, port #2 ring high.
void sendAllInputStates() {
  char inputStates[inputCount + 1];
  for (uint8_t _idx = 0; _idx < inputCount; _idx++) {
    if (digitalRead(inputPins[_idx]) == HIGH) {
      inputStates[_idx] = '1';
    } else {
      inputStates[_idx] = '0';
    }
  }
  inputStates[inputCount] = nullTrm;
  sendResponse(inputStates);
}

// Replies with one pin's level, "1" high or "0" low. For an output this is the
// level it is driving, read back from the pin itself.
void sendPinState(uint8_t pin) {
  if (digitalRead(pin) == HIGH) {
    sendResponse(powerStateOn);
  } else {
    sendResponse(powerStateOff);
  }
}

// Carries out one output's action - high, low, state or toggle - and replies:
// OK once the pin has been set, the state digit for a state read, or the error
// frame for an action the block does not define (065-070, 075-080).
void handleOutputCommand(uint8_t outputPin, uint8_t outputAction) {
  switch (outputAction) {
    case outputActionHigh:
      digitalWrite(outputPin, HIGH);
      sendResponse(okMessage);
      break;
    case outputActionLow:
      digitalWrite(outputPin, LOW);
      sendResponse(okMessage);
      break;
    case outputActionState:
      sendPinState(outputPin);
      break;
    case outputActionToggle:
      if (digitalRead(outputPin) == HIGH) {
        digitalWrite(outputPin, LOW);
      } else {
        digitalWrite(outputPin, HIGH);
      }
      sendResponse(okMessage);
      break;
    default:
      sendResponse(errorMessage);
      break;
  }
}

// Non-blocking motor service, called every loop() pass. While idle it only
// keeps the resting state current (below); while running it settles the duty
// bucket and makes two rollover-safe checks: a full bucket force-stops the
// motor and arms the cooldown, and otherwise a passed pulse deadline stops it
// normally.
void serviceMotor() {
  unsigned long now = millis();
  if (motorDirection == motorIdle) {
    serviceMotorRest(now);
    return;
  }
  updateMotorDutyAccumulator(now);
  if (motorDutyUsedMs >= MOTOR_DUTY_BUDGET_MS) {
    // run budget spent (also caps a single run at 1 min) -> stop + cooldown
    stopMotor(now);
    motorLockedOut = true;
    motorLockoutUntil = now + MOTOR_LOCKOUT_MS;
  } else if ((long)(now - motorStopAt) >= 0) {
    // normal end of pulse: MOTOR_PULSE_MS elapsed since the last run command
    stopMotor(now);
  }
}

// Keeps the resting motor's timers current: ends the cooldown lockout once its
// time has passed and drains the duty bucket as the rest goes by. Both were
// settled only when the next run command arrived, measured as a millis()
// difference, which reads wrongly once more than a rollover's worth of rest
// (about 25 days for the lockout's signed test) has gone by: the lockout could
// answer COOLDOWN again long after it ended. Settled as time passes, neither
// difference can grow that large. Costs nothing once the bucket is empty and
// no lockout is set.
void serviceMotorRest(unsigned long now) {
  if (motorLockedOut == true) {
    bool isLockoutOver = ((long)(now - motorLockoutUntil) >= 0);
    if (isLockoutOver == true) {
      motorLockedOut = false;
    }
  }
  if (motorDutyUsedMs > 0) {
    updateMotorDutyAccumulator(now);
  }
}

// Settles the duty-cycle leaky bucket up to "now": running fills it 1 ms per
// elapsed ms, resting drains 1 ms per MOTOR_DUTY_REST_RATIO ms. Draining
// advances the accounted timestamp only by whole drained units, so the
// remainder survives however often this is called. All arithmetic is unsigned
// millis() differences, so it is rollover-safe.
void updateMotorDutyAccumulator(unsigned long now) {
  unsigned long elapsed = now - motorDutyLastUpdate;
  if (motorDirection != motorIdle) {
    // running: every elapsed millisecond fills the bucket
    motorDutyUsedMs += elapsed;
    motorDutyLastUpdate = now;
  } else {
    // resting: drain the bucket at the configured ratio
    unsigned long drained = elapsed / MOTOR_DUTY_REST_RATIO;
    if (drained >= motorDutyUsedMs) {
      motorDutyUsedMs = 0;
      motorDutyLastUpdate = now; // bucket empty: nothing left to meter
    } else {
      motorDutyUsedMs -= drained;
      motorDutyLastUpdate += drained * MOTOR_DUTY_REST_RATIO; // keep remainder
    }
  }
}

// Drives both direction lines low and records which direction just ran and when
// it stopped, for the settle rule. The duty bucket is settled FIRST, while the
// direction still reads as running, so the last slice of run time is counted
// before draining begins. Safe to call when already idle.
void stopMotor(unsigned long now) {
  updateMotorDutyAccumulator(now);
  digitalWrite(MOTOR_FWD_PIN, LOW);
  digitalWrite(MOTOR_REV_PIN, LOW);
  if (motorDirection != motorIdle) {
    motorLastDirection = motorDirection;
    motorLastStop = now;
  }
  motorDirection = motorIdle;
}

// Handles a forward/reverse run command and sends the reply, enforcing in
// order:
//   1. Cooldown lockout: after filling the run budget, run commands answer
//      "BHE: COOLDOWN" until MOTOR_LOCKOUT_MS has elapsed.
//   2. Duty budget: the bucket must have room for one minimum pulse to start or
//      extend a run, otherwise "BHE: COOLDOWN" while it drains naturally (about
//      MOTOR_DUTY_REST_RATIO seconds of rest buy one second of run time).
//   3. Extension: the same direction repeated while running pushes the stop
//      deadline out to now + MOTOR_PULSE_MS. Total run time stays bounded by
//      the bucket, which serviceMotor() enforces as the run progresses.
//   4. Opposite direction while running: stopped immediately (never driven both
//      ways) and answered "BHE: WAIT"; the settle timer then blocks the
//      reversal until MOTOR_SETTLE_MS of rest.
//   5. Direction settle: from idle, starting opposite to the previous run within
//      MOTOR_SETTLE_MS of its stop answers "BHE: WAIT". The same direction needs
//      no settle.
//   6. Start: the requested line goes high for MOTOR_PULSE_MS, ended later by
//      serviceMotor(). The other line is already low, since the motor only
//      starts from idle and every path to idle drives both lines low, so the two
//      MOSFET gates can never be high together.
void handleMotorRunCommand(uint8_t requestedDirection) {
  unsigned long now = millis();
  // cooldown lockout check (flag + deadline, so rollover cannot re-lock)
  if (motorLockedOut) {
    if ((long)(now - motorLockoutUntil) < 0) {
      sendResponse(motorCoolMessage);
      return;
    }
    motorLockedOut = false; // cooldown has elapsed
  }
  // settle the duty bucket, then require headroom for one minimum pulse
  updateMotorDutyAccumulator(now);
  if ((motorDutyUsedMs + MOTOR_PULSE_MS) > MOTOR_DUTY_BUDGET_MS) {
    sendResponse(motorCoolMessage);
    return;
  }
  if (motorDirection != motorIdle) {
    if (motorDirection == requestedDirection) {
      // same direction repeated -> extend the pulse (velocity control)
      motorStopAt = now + MOTOR_PULSE_MS;
      sendResponse(okMessage);
    } else {
      // opposite direction while running -> stop now, settle before reversing
      stopMotor(now);
      sendResponse(motorWaitMessage);
    }
    return;
  }
  // idle: block a direction REVERSAL until the settle time has passed
  if ((motorLastDirection != motorIdle) &&
      (motorLastDirection != requestedDirection) &&
      ((now - motorLastStop) < MOTOR_SETTLE_MS)) {
    sendResponse(motorWaitMessage);
    return;
  }
  // Start for the minimum pulse length. The reply goes first, matching the
  // strip commands, so the hub is answered before any motor switching noise can
  // appear on the link.
  sendResponse(okMessage);
  motorDirection = requestedDirection;
  motorStopAt = now + MOTOR_PULSE_MS;
  motorDutyLastUpdate = now; // meter run time from this instant (drop any drain remainder)
  digitalWrite((requestedDirection == motorFwd) ? MOTOR_FWD_PIN : MOTOR_REV_PIN, HIGH);
}

// Reports whether the strip is emitting any light, returning true as soon as a
// non-black pixel is found so a lit strip costs almost nothing to detect.
// Brightness scaling is applied as colors are stored, so this reflects what the
// strip ACTUALLY displays: a running or paused effect reads as lit, a cleared
// strip or a 0,0,0 fill as blank. Brightness alone cannot blank the strip, since
// the level never maps below MIN_LED_BRIGHTNESS, though a very dark color at
// the dimmest level can still scale to black.
// The stored bytes are scanned as they are: getPixelColor() divides the
// brightness back out of every channel, a few milliseconds over a blank strip
// that a status read would spend before its reply, and gives 0 exactly when the
// stored bytes are 0.
bool isStripLit() {
  const uint8_t* pixelBytes = strip.getPixels();
  const uint16_t pixelByteCount = (uint16_t)NUM_LEDS * 3; // green, red, blue per pixel
  for (uint16_t _idx = 0; _idx < pixelByteCount; _idx++) {
    if (pixelBytes[_idx] != 0) {
      return true;
    }
  }
  return false;
}

// The effect a control command starts, or effectNone for a command that starts
// none: effectForCommand(ctrlAurora) -> effectAurora, effectForCommand(ctrlAbout) -> effectNone
uint8_t effectForCommand(uint16_t command) {
  for (uint8_t _idx = 0; _idx < EFFECT_COMMAND_COUNT; _idx++) {
    if (EFFECT_COMMANDS[_idx].command == command) {
      return EFFECT_COMMANDS[_idx].effect;
    }
  }
  return effectNone;
}

// The control command that starts an effect, or 0 for effectNone:
// commandForEffect(effectAurora) -> ctrlAurora (9)
uint16_t commandForEffect(uint8_t effect) {
  for (uint8_t _idx = 0; _idx < EFFECT_COMMAND_COUNT; _idx++) {
    if (EFFECT_COMMANDS[_idx].effect == effect) {
      return EFFECT_COMMANDS[_idx].command;
    }
  }
  return 0;
}

// Writes what the strip was last told to show into shownText (4 chars at
// least): the command number of the selected effect, running or paused ("9"),
// "c" while it holds a solid color, or "0" for nothing, as after LEDs off.
void writeStripShown(char* shownText) {
  uint8_t effect = selectedEffect();
  if (effect != effectNone) {
    itoa(commandForEffect(effect), shownText, 10);
    return;
  }
  if (staticColorShown == true) {
    strcpy(shownText, stripShownColor);
    return;
  }
  strcpy(shownText, stripShownNothing);
}

// Answers the strip's whole state in one reply, "lit~level~shown~running":
//   lit      1 while any pixel is lit, 0 while the strip is blank (isStripLit())
//   level    the brightness level last set, 0-255, lit or blank (showLedsBrightness())
//   shown    what the strip was last told to show (writeStripShown())
//   running  1 while the selected effect animates, 0 while it is paused or
//            none is selected
// "1~233~9~1" aurora running, "1~233~9~0" aurora paused, "1~120~c~0" a solid
// color, "0~255~0~0" off. It only reads, so it shows nothing on the strip.
void sendStripState() {
  const char* litText = powerStateOff;
  if (isStripLit()) {
    litText = powerStateOn;
  }
  char levelText[4];
  itoa(showLedsBrightness(), levelText, 10);
  char shownText[4];
  writeStripShown(shownText);
  const char* runningText = powerStateOff;
  if (effectIsActive()) {
    runningText = powerStateOn;
  }
  char stateText[STRIP_STATE_TEXT_SIZE];
  strcpy(stateText, litText);
  strcat(stateText, stripStateDelimiter);
  strcat(stateText, levelText);
  strcat(stateText, stripStateDelimiter);
  strcat(stateText, shownText);
  strcat(stateText, stripStateDelimiter);
  strcat(stateText, runningText);
  sendResponse(stateText);
}

// Reports the linear 0-255 level last commanded on register 16 - exactly what
// the UI slider was set to. The stored level is returned rather than
// back-calculated, because the perceptual curve in setBrightnessLevel()
// collapses many levels onto the same hardware value at the dim end.
uint16_t showLedsBrightness() {
  return ledBrightnessLevel;
}

// Turns the whole strip off. Brightness is already whatever
// setBrightnessLevel() last applied, so it is not re-sent here.
void clearStrip() {
  staticColorShown = false;
  strip.clear();
  strip.show();
}

// Writes the staged red/green/blue color into every pixel of the buffer, at
// the current brightness, without showing it.
void drawStagedColor() {
  for (uint16_t _idx = 0; _idx < NUM_LEDS; _idx++) {
    strip.setPixelColor(_idx, stagedRed, stagedGreen, stagedBlue);
  }
}

// Fills every pixel with the staged red/green/blue color and shows it. Calling
// it twice with the same channels simply paints the same color again.
void fillStripWithStagedColor() {
  drawStagedColor();
  staticColorShown = true;
  strip.show();
}

// Says whether a value is a power mode the link can set: POWER_MODE_1X or
// POWER_MODE_2X.
// isPowerMode(2) -> true, isPowerMode(3) -> false
bool isPowerMode(uint16_t mode) {
  bool isMode1x = (mode == POWER_MODE_1X);
  bool isMode2x = (mode == POWER_MODE_2X);
  return (isMode1x || isMode2x);
}

// Reads the saved power mode from the EEPROM. Gives DEFAULT_POWER_MODE when
// none was saved or what is there is not a whole, valid setting: the marker
// missing, the mode and its inverted copy disagreeing, or a value that is not
// a mode (a percentage saved by a sketch before v27).
uint8_t loadPowerMode() {
  uint8_t savedMarker = EEPROM.read(POWER_MODE_EEPROM_ADDRESS);
  uint8_t savedMode = EEPROM.read(POWER_MODE_EEPROM_ADDRESS + 1);
  uint8_t savedInverse = EEPROM.read(POWER_MODE_EEPROM_ADDRESS + 2);
  uint8_t expectedInverse = (uint8_t)(~savedMode);
  bool isMarkerPresent = (savedMarker == POWER_MODE_EEPROM_MARKER);
  bool isCopyMatching = (savedInverse == expectedInverse);
  if (isMarkerPresent && isCopyMatching && isPowerMode(savedMode)) {
    return savedMode;
  }
  return DEFAULT_POWER_MODE;
}

// Saves a power mode to the EEPROM for loadPowerMode(). update() writes only
// the bytes that differ, so saving the mode already there wears nothing. The
// marker goes last: a save cut short by a power loss leaves a setting that does
// not check out, and so the default, rather than a wrong mode.
void savePowerMode(uint8_t mode) {
  uint8_t inverseMode = (uint8_t)(~mode);
  EEPROM.update(POWER_MODE_EEPROM_ADDRESS + 1, mode);
  EEPROM.update(POWER_MODE_EEPROM_ADDRESS + 2, inverseMode);
  EEPROM.update(POWER_MODE_EEPROM_ADDRESS, POWER_MODE_EEPROM_MARKER);
}

// Sets the strip's power mode (a value isPowerMode() accepts), saves it, and
// applies it at once: the brightness level in use is mapped again under the
// new ceiling and the strip redrawn. Called after the reply is sent.
void setPowerMode(uint8_t mode) {
  powerMode = mode;
  savePowerMode(mode);
  setBrightnessLevel(ledBrightnessLevel);
}

// The highest hardware brightness (1-255) the power mode in use allows: the
// one at which every LED showing full white draws STRIP_CURRENT_LIMIT_MA in
// all, rounded down so the limit is never passed, or FULL_LED_BRIGHTNESS when
// the LEDs cannot draw that much. An LED's current follows the brightness in
// a straight line, and full white is the most any picture can draw.
// 1x: 60 LEDs * 60 mA = 3600 mA, under the limit   -> 255
// 2x: 120 LEDs * 60 mA = 7200 mA, 255 * 3750 / 7200 -> 132 (3727 mA)
uint8_t maxBrightnessForPowerMode() {
  uint8_t stripCount = powerMode; // the mode is the number of strips in parallel
  uint16_t ledCount = (uint16_t)NUM_LEDS * stripCount;
  uint32_t fullWhiteCurrentMa = (uint32_t)ledCount * LED_FULL_WHITE_CURRENT_MA;
  if (fullWhiteCurrentMa <= STRIP_CURRENT_LIMIT_MA) {
    return FULL_LED_BRIGHTNESS;
  }
  uint32_t scaledLimit = (uint32_t)FULL_LED_BRIGHTNESS * STRIP_CURRENT_LIMIT_MA;
  uint32_t limitedBrightness = scaledLimit / fullWhiteCurrentMa;
  return (uint8_t)limitedBrightness;
}

// The hardware brightness (1-255) a 0-255 level maps to under the power mode
// in use. The ceiling is maxBrightnessForPowerMode() and the floor
// MIN_LED_BRIGHTNESS. The eye's
// response to light is roughly logarithmic, so a linear map spends most of its
// visible change in the bottom few slider steps. Squaring the level first
// (hw = floor + span * (level/255)^2) is the inverse shape, so equal level
// steps read as equal brightness steps. Level 0 gives the floor and 255 the
// ceiling; only the path between them is curved.
// brightnessForLevel(255) -> 132 in 2x mode
uint8_t brightnessForLevel(uint8_t level) {
  uint16_t maxBrightness = maxBrightnessForPowerMode();
  uint16_t brightnessSpan = maxBrightness - MIN_LED_BRIGHTNESS;
  // (level^2 * span) / 255^2, rounded to nearest; peaks below 17M so it fits
  // comfortably in the uint32_t intermediate
  uint32_t curvedOffset =
      ((uint32_t)level * level * brightnessSpan + (65025UL / 2)) / 65025UL;
  return (uint8_t)(MIN_LED_BRIGHTNESS + curvedOffset);
}

// Sets the display brightness from a 0-255 level, mapped by
// brightnessForLevel(). Staying above 0 avoids setBrightness(0), which rescales
// the pixel buffer to all-zero and discards the stored colors. The raw level is
// kept for showLedsBrightness(), since the curve rounds too coarsely to invert.
//
// Applies at once. setBrightness() rescales the pixel buffer in place, which is
// lossy: at a low level most channels round to 0 or 1, and scaling that back up
// gives another hue or black, so a color did not survive a dip in brightness.
// The buffer is therefore drawn again from its source at the new brightness - a
// running or paused effect's frame, or the staged color while a solid fill is
// shown. A blank strip has no source and stays blank. Called after the reply is
// sent, so the show() here still respects reply-before-show.
void setBrightnessLevel(uint8_t level) {
  ledBrightnessLevel = level; // remembered linearly for the UI read-back
  ledBrightness = brightnessForLevel(level);
  strip.setBrightness(ledBrightness);
  bool isEffectDrawn = drawEffectFrame();
  if ((isEffectDrawn == false) && (staticColorShown == true)) {
    drawStagedColor();
  }
  strip.show();
}

// Sends a delimiter-framed ("|message|\n") reply to the hub. print() only
// queues bytes into the transmit buffer, so the reply is flushed before
// returning: callers that update the strip immediately afterwards depend on it
// already being on the wire before show() turns interrupts off.
// HardwareSerial::flush() drains the TRANSMIT buffer and, unlike
// SoftwareSerial's, leaves the receive buffer alone, so a command arriving
// during the reply is still queued. Reception continues on interrupt
// throughout, so nothing is lost while this waits.
void sendResponse(const char* message) {
  Serial.print(respDelimiter);
  Serial.print(message);
  Serial.print(respDelimiter);
  Serial.print('\n');
  Serial.flush();
}
