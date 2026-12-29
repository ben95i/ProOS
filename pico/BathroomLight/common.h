// =====================================================================================
// common.h
// BathroomLight: what every file of the sketch shares: the character and time constants, the
// LED numbers and names, and the values of the light modes and of day and night mode.
// =====================================================================================
#pragma once

#include <Arduino.h>

// ---- common resources ----
const char NULL_TERMINATOR = '\0';
const char NEW_LINE = '\n';
const char CARRIAGE_RETURN = '\r';
const uint32_t MS_PER_SECOND = 1000;
const uint32_t MS_PER_TENTH_SECOND = 100;
const uint32_t TENTHS_PER_SECOND = 10;
const uint32_t SECONDS_PER_MINUTE = 60;
const uint32_t SECONDS_PER_HOUR = 3600;
const uint32_t SECONDS_PER_DAY = 86400;
const uint32_t MINUTES_PER_HOUR = 60;
const uint32_t HOURS_PER_DAY = 24;

// ---- LEDs: settings and per-LED state are arrays indexed by these numbers ----
const uint8_t LED0 = 0;      // PWM LED with brightness and fades
const uint8_t LED1 = 1;      // on/off LED
const uint8_t LED_COUNT = 2;
const char *const LED_NAMES[] = { "LED0", "LED1" };
static_assert(sizeof(LED_NAMES) / sizeof(LED_NAMES[0]) == LED_COUNT, "one name per LED");

// light modes (value of COMMAND_SET_LED0_MODE / COMMAND_SET_LED1_MODE), stored per LED
const uint16_t LIGHT_MODE_ALWAYS_OFF = 0; // the LED stays off, commands can't turn it on
const uint16_t LIGHT_MODE_MOTION = 1;     // detections within the LED's distance turn it on and off
const uint16_t LIGHT_MODE_ALWAYS_ON = 2;  // the LED stays on, commands can't turn it off
const char *const LIGHT_MODE_NAMES[] = { "always off", "motion activated", "always on" };
const uint8_t LIGHT_MODE_NAME_COUNT = sizeof(LIGHT_MODE_NAMES) / sizeof(LIGHT_MODE_NAMES[0]);
static_assert(LIGHT_MODE_NAME_COUNT == LIGHT_MODE_ALWAYS_ON + 1, "one name per light mode");

// day and night modes (value of COMMAND_SET_DAY_NIGHT_MODE), stored
const uint16_t DAY_NIGHT_MODE_OFF = 0; // every LED uses its day trigger distance at all hours
const uint16_t DAY_NIGHT_MODE_ON = 1;  // every LED uses its night trigger distance during the night

// ---- Wi-Fi (defined in BathroomLight.ino) ----
extern bool wifiConnected; // last connection state written to the log
