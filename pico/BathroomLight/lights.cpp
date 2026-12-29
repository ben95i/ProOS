// =====================================================================================
// lights.cpp
// BathroomLight: the LED outputs: LED0's PWM, fades and fade preview, LED1, and the on-board
// activity LED. See lights.h.
// =====================================================================================
#include "lights.h"
#include "log.h"
#include "settings.h"

// ---- GPIO pins ----
const uint8_t CYW43_GPIO_PIN_OFFSET = 64; // arduino-pico numbers the Wi-Fi chip's GPIOs from 64
const uint8_t REGULATOR_MODE_PIN = CYW43_GPIO_PIN_OFFSET + CYW43_WL_GPIO_SMPS_PIN; // RT6150 PS pin, HIGH = PWM mode

// ---- on states ----
const int16_t LIGHT_STATE_OFF = 0; // reply of the read on state actions
const int16_t LIGHT_STATE_ON = 1;

// ---- LED1, LED0's PWM and fades, the activity LED ----
bool led1On = false;                            // LED1 switches on and off at once, it has no fade
// The TC4420 and the MOSFET switching the LEDs to 12V cannot end a pulse this short: on the
// LivingRoomLamp's identical driver, held at 128ns and 160ns pulses the LEDs stayed fully on,
// at 224ns they dimmed as they should. Every level's pulse is moved up to at least this, with
// a margin.
const uint64_t LED0_MIN_PULSE_NS = 320;
const uint64_t NS_PER_SECOND = 1000000000;
const uint64_t PWM_COUNT_NS = (PWM_CLOCK_DIVIDER * NS_PER_SECOND) / F_CPU; // one duty count, 8ns at divider 1
const uint32_t LED0_MIN_DUTY = (uint32_t)((LED0_MIN_PULSE_NS - 1) / PWM_COUNT_NS + 1); // rounded up: 40 at divider 1
static_assert(PWM_COUNT_NS > 0, "the PWM duty count must last at least 1ns");
// Milliseconds per level of every LED0 fade, one per fade time setting (1-5): about 1, 2, 3, 5
// and 15 s from off to full. A fade between two other levels takes its share of that.
const uint8_t LED0_FADE_STEP_MS[] = { 4, 8, 12, 20, 59 };
const uint8_t LED0_FADE_TIME_COUNT = sizeof(LED0_FADE_STEP_MS) / sizeof(LED0_FADE_STEP_MS[0]);
static_assert(LED0_FADE_TIME_COUNT == LED0_FADE_TIME_MAX - LED0_FADE_TIME_MIN + 1, "one step time per fade time");
const uint16_t ACTIVITY_LED_BLINK_MS = 100;      // on-board LED lights this long for each command
static bool activityLedOn = false;               // true while the on-board LED shows a command
static uint32_t activityLedOnMs = 0;             // when the on-board LED was last lit
// A fade moves LED0 through positions between the whole levels, 256 to a level, so its light
// changes by a duty count at a time rather than a whole level at a time.
const int32_t LED0_POSITION_SCALE = 256;
static int32_t pwmLED0Position = 0;              // where LED0 is, in 1/256 levels: 0 = off, 65280 = level 255
int16_t pwmLED0Level = 0;                        // the nearest whole level, at least 1 while lit: 0 = off, 255 = 100%
static uint16_t pwmLED0Duty = 0;                 // the duty cycle last written to the output
int16_t pwmLED0TargetLevel = 0;                  // level the LED is at or heading to, a fade runs until it is there
static int32_t pwmLED0FadeStartPosition = 0;     // where the running fade began
static uint32_t pwmLED0FadeStartMs = 0;          // when the running fade began
static uint32_t pwmLED0FadeDurationMs = 0;       // how long the running fade takes from start to target
const uint16_t FADE_PREVIEW_HOLD_MS = 600;       // pause between the preview's two fades
FadePreviewPhase fadePreviewPhase = FADE_PREVIEW_IDLE;
static int16_t fadePreviewReturnLevel = 0;       // the level LED0 was at or heading to when the preview began
static uint32_t fadePreviewHoldStartMs = 0;      // when the preview reached the opposite level
// CIE 1931 lightness curve: converts a 0-255 brightness level to a 12-bit value (0-4095) so
// equal level steps look like equal brightness steps. Every level has its own value, so fades
// have no flat spots; pwmLED0DutyForPosition() reads between levels and scales the value into
// the PWM's LED0_MIN_DUTY-8191.
const uint32_t ANTI_LOGARITHMIC_TABLE_MAX = 4095; // the table's full on
const uint16_t ANTI_LOGARITHMIC_TABLE[256] = {
      0,    2,    4,    5,    7,    9,   11,   12,   14,   16,   18,   20,   21,   23,   25,   27,
     28,   30,   32,   34,   36,   37,   39,   41,   43,   45,   47,   49,   52,   54,   56,   59,
     61,   64,   66,   69,   72,   75,   77,   80,   83,   87,   90,   93,   96,  100,  103,  107,
    111,  115,  118,  122,  126,  131,  135,  139,  144,  148,  153,  157,  162,  167,  172,  177,
    182,  187,  193,  198,  204,  209,  215,  221,  227,  233,  239,  246,  252,  259,  265,  272,
    279,  286,  293,  300,  308,  315,  323,  330,  338,  346,  354,  362,  371,  379,  388,  396,
    405,  414,  423,  432,  442,  451,  461,  470,  480,  490,  501,  511,  521,  532,  543,  553,
    564,  576,  587,  598,  610,  622,  634,  646,  658,  670,  683,  695,  708,  721,  734,  748,
    761,  775,  788,  802,  816,  831,  845,  860,  874,  889,  904,  920,  935,  951,  966,  982,
    999, 1015, 1031, 1048, 1065, 1082, 1099, 1116, 1134, 1152, 1170, 1188, 1206, 1224, 1243, 1262,
   1281, 1300, 1320, 1339, 1359, 1379, 1399, 1420, 1440, 1461, 1482, 1503, 1525, 1546, 1568, 1590,
   1612, 1635, 1657, 1680, 1703, 1726, 1750, 1774, 1797, 1822, 1846, 1870, 1895, 1920, 1945, 1971,
   1996, 2022, 2048, 2074, 2101, 2128, 2155, 2182, 2209, 2237, 2265, 2293, 2321, 2350, 2378, 2407,
   2437, 2466, 2496, 2526, 2556, 2587, 2617, 2648, 2679, 2711, 2743, 2774, 2807, 2839, 2872, 2905,
   2938, 2971, 3005, 3039, 3073, 3107, 3142, 3177, 3212, 3248, 3283, 3319, 3356, 3392, 3429, 3466,
   3503, 3541, 3578, 3617, 3655, 3694, 3732, 3772, 3811, 3851, 3891, 3931, 3972, 4012, 4054, 4095,
};

// ==== LED outputs ====

// Holds the Pico W's RT6150 3.3V regulator in fixed-frequency PWM mode. Its default
// power-saving mode skips switching cycles at light load, which leaves a low-frequency
// ripple on the 3.3V rail; PWM mode keeps the rail steady for a few mA more idle current.
void forceRegulatorPwmMode() {
  pinMode(REGULATOR_MODE_PIN, OUTPUT);
  digitalWrite(REGULATOR_MODE_PIN, HIGH);
}

// Limits a requested brightness level to 0-255.
int16_t clampPwmLevel(int16_t requestedLevel) {
  int16_t clampedLevel = requestedLevel;
  if (clampedLevel >= PWM_MAX_LEVEL) {
    clampedLevel = PWM_MAX_LEVEL;
  }
  if (clampedLevel <= 0) {
    clampedLevel = 0;
  }
  return clampedLevel;
}

// Returns the 13-bit duty cycle for a position in 1/256 levels (0-65280): 0 for off, otherwise
// the anti-logarithmic table read between the two levels the position falls between, scaled
// into LED0_MIN_DUTY-8191, so a fade passes through every duty count on its way instead of
// jumping a level at a time, no pulse is too short for the driver, and full on stays 8191.
// Position 256 (level 1) gives 44 (352ns), position 384 (level 1.5) 46, level 2 48.
static uint16_t pwmLED0DutyForPosition(int32_t position) {
  bool off = (position <= 0);
  if (off) {
    return 0;
  }
  int32_t lowerLevel = position / LED0_POSITION_SCALE;
  int32_t fraction = position % LED0_POSITION_SCALE;
  int32_t upperLevel = lowerLevel + 1;
  if (upperLevel > PWM_MAX_LEVEL) {
    upperLevel = PWM_MAX_LEVEL;
  }
  uint32_t lowerTableValue = ANTI_LOGARITHMIC_TABLE[lowerLevel];
  uint32_t upperTableValue = ANTI_LOGARITHMIC_TABLE[upperLevel];
  uint32_t tableStep = upperTableValue - lowerTableValue;
  uint32_t fractionOfStep = tableStep * (uint32_t)fraction;
  uint32_t scaledLowerValue = lowerTableValue * LED0_POSITION_SCALE;
  uint64_t fineTableValue = scaledLowerValue + fractionOfStep; // table counts x 256
  uint64_t fineTableMax = (uint64_t)ANTI_LOGARITHMIC_TABLE_MAX * LED0_POSITION_SCALE;
  uint64_t dutyAboveMinimum = PWM_DUTY_MAX - LED0_MIN_DUTY;
  uint64_t scaledProduct = fineTableValue * dutyAboveMinimum;
  uint64_t roundingHalf = fineTableMax / 2;
  uint64_t scaledDuty = (scaledProduct + roundingHalf) / fineTableMax;
  uint32_t dutyCycle = LED0_MIN_DUTY + (uint32_t)scaledDuty;
  return (uint16_t)dutyCycle;
}

// Sets pwmLED0 to a position in 1/256 levels (0-65280): the duty cycle from
// pwmLED0DutyForPosition(), with fully on and off as a plain digital output. The output is
// written only when the duty cycle changes, as a slow fade stays on one for several loops.
// pwmLED0Level follows as the nearest whole level, at least 1 while LED0 is lit at all.
static void setPwmLED0Position(int32_t position) {
  uint16_t dutyCycle = pwmLED0DutyForPosition(position);
  bool dutyChanged = (dutyCycle != pwmLED0Duty);
  if (dutyChanged) {
    bool fullyOn = (dutyCycle == PWM_DUTY_MAX);
    bool fullyOff = (dutyCycle == 0);
    if (fullyOn) {
      digitalWrite(PWM_LED0_POWER_PIN, HIGH);
    } else if (fullyOff) {
      digitalWrite(PWM_LED0_POWER_PIN, LOW);
    } else {
      analogWrite(PWM_LED0_POWER_PIN, dutyCycle);
    }
    pwmLED0Duty = dutyCycle;
  }
  pwmLED0Position = position;
  int32_t roundingHalf = LED0_POSITION_SCALE / 2;
  int32_t nearestLevel = (position + roundingHalf) / LED0_POSITION_SCALE;
  bool lit = (position > 0);
  if (lit && nearestLevel == 0) {
    nearestLevel = 1;
  }
  pwmLED0Level = (int16_t)nearestLevel;
}

// Sets pwmLED0 straight to a whole level, clamped to 0-255.
void setPwmLED0(int16_t requestedLevel) {
  int16_t level = clampPwmLevel(requestedLevel);
  int32_t position = (int32_t)level * LED0_POSITION_SCALE;
  setPwmLED0Position(position);
}

// Returns true while a fade is running: LED0 is not yet at its target level.
bool pwmLED0FadeRunning() {
  int32_t targetPosition = (int32_t)pwmLED0TargetLevel * LED0_POSITION_SCALE;
  bool fadeRunning = (pwmLED0Position != targetPosition);
  return fadeRunning;
}

// Returns the milliseconds per level of LED0's fades at the fade time setting: 12 at 3.
static uint8_t led0FadeStepMs() {
  uint8_t stepIndex = settings.led0FadeTime - LED0_FADE_TIME_MIN;
  return LED0_FADE_STEP_MS[stepIndex];
}

// Returns how long a fade from off to full takes at a fade time setting, in tenths of a
// second: 31 (3.1 s) at 3.
uint32_t led0FullFadeTenths(uint8_t fadeTime) {
  uint8_t stepIndex = fadeTime - LED0_FADE_TIME_MIN;
  uint32_t stepMs = LED0_FADE_STEP_MS[stepIndex];
  uint32_t fullFadeMs = stepMs * PWM_MAX_LEVEL;
  uint32_t roundingHalf = MS_PER_TENTH_SECOND / 2;
  uint32_t fullFadeTenths = (fullFadeMs + roundingHalf) / MS_PER_TENTH_SECOND;
  return fullFadeTenths;
}

// Starts a non-blocking fade from where LED0 is to the target level, at the speed of the fade
// time setting: its duration is the distance in levels times the setting's milliseconds per
// level, so 255 to 0 at fade time 3 takes 3060 ms and 128 to 0 half that. A new fade replaces
// any fade already in progress, from wherever it had got to; a fade preview calls this
// directly, every other fade goes through startFadePwmLED0().
static void beginPwmLED0Fade(int16_t requestedTarget) {
  pwmLED0TargetLevel = clampPwmLevel(requestedTarget);
  int32_t targetPosition = (int32_t)pwmLED0TargetLevel * LED0_POSITION_SCALE;
  int32_t positionDifference = targetPosition - pwmLED0Position;
  uint32_t distance = (uint32_t)abs(positionDifference);
  uint32_t stepMs = led0FadeStepMs();
  uint32_t distanceTimesStep = distance * stepMs;
  pwmLED0FadeDurationMs = distanceTimesStep / LED0_POSITION_SCALE;
  pwmLED0FadeStartPosition = pwmLED0Position;
  pwmLED0FadeStartMs = millis();
}

// Ends a running fade preview where it is, so the change that called this takes over LED0.
void endFadePreview() {
  fadePreviewPhase = FADE_PREVIEW_IDLE;
}

// Starts a fade of LED0 to the target level (see beginPwmLED0Fade), ending any fade preview.
static void startFadePwmLED0(int16_t requestedTarget) {
  endFadePreview();
  beginPwmLED0Fade(requestedTarget);
}

// Returns the level LED0 is at or heading to, leaving out a fade preview: while one runs, the
// level it returns to. Every on state and brightness reply reads this, so a preview never
// shows as LED0 turning on or off.
int16_t led0SettledLevel() {
  bool previewRunning = (fadePreviewPhase != FADE_PREVIEW_IDLE);
  if (previewRunning) {
    return fadePreviewReturnLevel;
  }
  return pwmLED0TargetLevel;
}

// Moves a running fade on; called from the superloop. LED0's position follows the time since
// the fade began in a straight line, which the lightness curve turns into an even change in
// how bright it looks, and every pass of the loop updates it, so the light changes by a duty
// count at a time however slow the fade. Time lost while the loop was busy (serving a slow
// client) is caught up on the next pass, so the fade keeps its overall duration.
void updatePwmLED0Fade() {
  bool fadeRunning = pwmLED0FadeRunning();
  if (!fadeRunning) {
    return;
  }
  int32_t targetPosition = (int32_t)pwmLED0TargetLevel * LED0_POSITION_SCALE;
  uint32_t msSinceStart = millis() - pwmLED0FadeStartMs;
  bool fadeFinished = (msSinceStart >= pwmLED0FadeDurationMs);
  if (fadeFinished) {
    setPwmLED0Position(targetPosition);
    return;
  }
  int64_t fadeDistance = targetPosition - pwmLED0FadeStartPosition; // negative while fading down
  int64_t distanceTimesElapsed = fadeDistance * (int64_t)msSinceStart;
  int64_t distanceTravelled = distanceTimesElapsed / (int64_t)pwmLED0FadeDurationMs;
  int32_t position = pwmLED0FadeStartPosition + (int32_t)distanceTravelled;
  setPwmLED0Position(position);
}

// Starts a fade preview of the fade time setting (see FadePreviewPhase): LED0 fades off when it
// is on or fading on, else in to its on level, holds, then fades back. It runs in every light
// mode, as it always ends where it began. A preview started while one runs keeps the first
// one's return level, so a run of new fade times still ends where LED0 was.
void startFadePreview() {
  int16_t returnLevel = led0SettledLevel();
  bool led0OnOrFadingOn = (returnLevel > 0);
  int16_t oppositeLevel = settings.led0OnLevel;
  if (led0OnOrFadingOn) {
    oppositeLevel = 0;
  }
  fadePreviewReturnLevel = returnLevel;
  fadePreviewPhase = FADE_PREVIEW_OUT;
  beginPwmLED0Fade(oppositeLevel);
  logMessage("fade preview: LED0 fading to %d, then back to %d", oppositeLevel, returnLevel);
}

// Moves a fade preview on once each part ends: the fade out into the hold, the hold into the
// fade back, the fade back into no preview; called from the superloop after updatePwmLED0Fade().
void updateFadePreview() {
  bool fadeFinished = !pwmLED0FadeRunning();
  switch (fadePreviewPhase) {
    case FADE_PREVIEW_OUT:
      if (fadeFinished) {
        fadePreviewPhase = FADE_PREVIEW_HOLD;
        fadePreviewHoldStartMs = millis();
      }
      break;
    case FADE_PREVIEW_HOLD: {
      uint32_t msHeld = millis() - fadePreviewHoldStartMs;
      bool holdFinished = (msHeld >= FADE_PREVIEW_HOLD_MS);
      if (holdFinished) {
        fadePreviewPhase = FADE_PREVIEW_BACK;
        beginPwmLED0Fade(fadePreviewReturnLevel);
      }
      break;
    }
    case FADE_PREVIEW_BACK:
      if (fadeFinished) {
        fadePreviewPhase = FADE_PREVIEW_IDLE;
        logMessage("fade preview: LED0 back at %d", pwmLED0Level);
      }
      break;
    default:
      break;
  }
}

// Switches LED1 on (true) or off (false) at once.
void setLED1(bool turnOn) {
  if (turnOn) {
    digitalWrite(LED1_POWER_PIN, HIGH);
  } else {
    digitalWrite(LED1_POWER_PIN, LOW);
  }
  led1On = turnOn;
}

// Returns true while an LED is on or on its way on: LED0 while its fade target is above 0 (the
// level a fade preview returns to while one runs), LED1 while it is switched on.
bool ledIsOnOrFadingOn(uint8_t led) {
  if (led == LED0) {
    int16_t settledLevel = led0SettledLevel();
    bool led0OnOrFadingOn = (settledLevel > 0);
    return led0OnOrFadingOn;
  }
  return led1On;
}

// Returns an LED's on state for a reply: LIGHT_STATE_ON (1) while it is on or fading on,
// LIGHT_STATE_OFF (0) while it is off or fading off.
int16_t ledOnState(uint8_t led) {
  bool onOrFadingOn = ledIsOnOrFadingOn(led);
  int16_t onState = LIGHT_STATE_OFF;
  if (onOrFadingOn) {
    onState = LIGHT_STATE_ON;
  }
  return onState;
}

// Turns an LED on: LED0 fades in to pwmLevel at its fade time, LED1 switches on at once and
// ignores the level. turnLedOn(LED0, settings.led0OnLevel)
void turnLedOn(uint8_t led, int16_t pwmLevel) {
  if (led == LED0) {
    startFadePwmLED0(pwmLevel);
  } else {
    setLED1(true);
  }
}

// Turns an LED off: LED0 fades off at its fade time, LED1 switches off at once.
void turnLedOff(uint8_t led) {
  if (led == LED0) {
    startFadePwmLED0(0);
  } else {
    setLED1(false);
  }
}

// Logs an LED coming on, after turnLedOn: "<reason>: LED0 fading in to 200" or "<reason>: LED1 on".
void logLedTurningOn(uint8_t led, const char *reason) {
  const char *ledName = LED_NAMES[led];
  if (led == LED0) {
    logMessage("%s: %s fading in to %d", reason, ledName, pwmLED0TargetLevel);
  } else {
    logMessage("%s: %s on", reason, ledName);
  }
}

// Logs an LED going off: "<reason>: LED0 fading off" or "<reason>: LED1 off".
void logLedTurningOff(uint8_t led, const char *reason) {
  const char *ledName = LED_NAMES[led];
  if (led == LED0) {
    logMessage("%s: %s fading off", reason, ledName);
  } else {
    logMessage("%s: %s off", reason, ledName);
  }
}

// Lights the on-board LED to show a command ran; updateActivityLed() turns it off again, so
// nothing waits. A command arriving while it is lit restarts the blink.
void blinkActivityLed() {
  if (!activityLedOn) {
    digitalWrite(LED_BUILTIN, HIGH);
  }
  activityLedOn = true;
  activityLedOnMs = millis();
}

// Turns the on-board LED off once it has been lit for ACTIVITY_LED_BLINK_MS; called from the superloop.
void updateActivityLed() {
  if (!activityLedOn) {
    return;
  }
  uint32_t msLit = millis() - activityLedOnMs;
  bool blinkFinished = (msLit >= ACTIVITY_LED_BLINK_MS);
  if (!blinkFinished) {
    return;
  }
  digitalWrite(LED_BUILTIN, LOW);
  activityLedOn = false;
}
