// =====================================================================================
// zones.cpp
// BathroomLight: each LED's zone: who is in it, and the motion activated LEDs it turns on and
// off. See zones.h.
// =====================================================================================
#include "zones.h"
#include "log.h"
#include "settings.h"
#include "daynight.h"
#include "lights.h"
#include "modes.h"
#include "radar.h"

// ---- zone occupancy ----
// an LED's zone is occupied from motion within its trigger distance until nothing has been
// detected within its hold distance (calculateZoneHoldRangeCm) for its off delay
bool zoneOccupied[LED_COUNT] = { false, false };
uint32_t zoneLastDetectionMs[LED_COUNT] = { 0, 0 };

// ==== hold time and distances ====

// Returns how long an LED's zone stays occupied after its last detection: the LED's off delay.
// It counts from the last detection within the zone's hold distance (calculateZoneHoldRangeCm),
// so leaving that distance but staying in the room starts it at once; leaving the sensor's
// view altogether adds the sensor's own hold (RADAR_DISAPPEAR_DELAY_S), as the sensor keeps
// reporting the target that long.
uint32_t calculateZoneHoldMs(uint8_t led) {
  uint32_t offDelaySeconds = settings.offDelaySeconds[led];
  uint32_t zoneHoldMs = offDelaySeconds * MS_PER_SECOND;
  return zoneHoldMs;
}

// Returns the distance the sensor detects out to: the farther of the two LEDs' trigger
// distances in effect (day or night), so the sensor ignores movement beyond both zones (such as
// a passing doorway).
uint16_t calculateSensorRangeCm() {
  uint16_t sensorRangeCm = 0;
  for (uint8_t led = 0; led < LED_COUNT; led++) {
    uint16_t ledRangeCm = activeTriggerRangeCm(led);
    if (ledRangeCm > sensorRangeCm) {
      sensorRangeCm = ledRangeCm;
    }
  }
  return sensorRangeCm;
}

// Returns the distance within which a target keeps an occupied zone occupied: the farther of
// the two trigger distances, the same for both LEDs, so anyone there, moving or still, keeps
// every light that is on lit. Accent 91 cm, main 25 cm: 91 for both.
uint16_t calculateZoneHoldRangeCm() {
  uint16_t fartherRangeCm = calculateSensorRangeCm();
  return fartherRangeCm;
}

// ==== occupancy ====

// Updates one LED's zone from the latest report's targets, and in motion activated mode turns
// the LED on when someone arrives in its zone. The rules, checked on every report:
//   arrive: the motion target within the LED's own trigger distance occupies an empty zone,
//           whatever the sensor's overall state
//   hold:   an occupied zone stays occupied while the motion or presence target is within the
//           hold distance (calculateZoneHoldRangeCm), the farther trigger distance
//   leave:  updateZoneOccupancy() empties a zone held by nothing for the LED's off delay
//   off:    in motion activated mode an off command empties the zone at once (clearZoneByCommand)
//   mode:   a change of light mode empties the zone at once (changeLedLightMode), including the
//           switch to always off that an off command makes in always on mode
// Zones are tracked in every light mode.
void handleZoneDetection(uint8_t led, const RadarTarget &motion, const RadarTarget &presence) {
  uint16_t zoneRangeCm = activeTriggerRangeCm(led);
  uint16_t holdRangeCm = calculateZoneHoldRangeCm();
  bool motionInZone = motion.seen && (motion.distanceCm <= zoneRangeCm);
  bool motionWithinHold = motion.seen && (motion.distanceCm <= holdRangeCm);
  bool presenceWithinHold = presence.seen && (presence.distanceCm <= holdRangeCm);
  bool targetWithinHold = motionWithinHold || presenceWithinHold;
  bool holdKeepsZoneOccupied = zoneOccupied[led] && targetWithinHold;
  bool detected = motionInZone || holdKeepsZoneOccupied;
  if (!detected) {
    return;
  }
  zoneLastDetectionMs[led] = millis();
  if (zoneOccupied[led]) {
    return;
  }
  // an empty zone is only ever occupied by motion, so the motion target is what arrived
  zoneOccupied[led] = true;
  const char *ledName = LED_NAMES[led];
  uint16_t arrivalDistanceCm = motion.distanceCm;
  uint8_t lightMode = settings.lightMode[led];
  bool motionActivated = (lightMode == LIGHT_MODE_MOTION);
  if (!motionActivated) {
    const char *modeName = lightModeName(lightMode);
    logMessage("motion at %ucm: %s in %s mode", arrivalDistanceCm, ledName, modeName);
    return;
  }
  // turn on only when the LED is off or on its way off;
  // an LED that is already on keeps its current level
  bool ledOnOrFadingOn = ledIsOnOrFadingOn(led);
  if (ledOnOrFadingOn) {
    logMessage("motion at %ucm: %s already on", arrivalDistanceCm, ledName);
    return;
  }
  turnLedOn(led, settings.led0OnLevel);
  char reason[LOG_TEXT_LENGTH];
  snprintf(reason, sizeof(reason), "motion at %ucm", arrivalDistanceCm);
  logLedTurningOn(led, reason);
}

// Marks an LED's zone vacant once nothing has been detected in it for the LED's off delay, and
// in motion activated mode turns the LED off.
static void updateZoneOccupancy(uint8_t led) {
  if (!zoneOccupied[led]) {
    return;
  }
  uint32_t msSinceDetection = millis() - zoneLastDetectionMs[led];
  uint32_t zoneHoldMs = calculateZoneHoldMs(led);
  bool stillHeld = (msSinceDetection < zoneHoldMs);
  if (stillHeld) {
    return;
  }
  zoneOccupied[led] = false;
  bool motionActivated = (settings.lightMode[led] == LIGHT_MODE_MOTION);
  bool ledOnOrFadingOn = ledIsOnOrFadingOn(led);
  bool turnOff = motionActivated && ledOnOrFadingOn;
  uint16_t holdRangeCm = calculateZoneHoldRangeCm();
  char reason[LOG_TEXT_LENGTH];
  snprintf(reason, sizeof(reason), "nothing within %ucm for %us",
           holdRangeCm, settings.offDelaySeconds[led]);
  if (turnOff) {
    turnLedOff(led);
    logLedTurningOff(led, reason);
  } else {
    const char *ledName = LED_NAMES[led];
    logMessage("%s: %s zone vacant", reason, ledName);
  }
}

// Checks every LED's zone for the end of its off delay; called from the superloop.
void updateOccupancy() {
  for (uint8_t led = 0; led < LED_COUNT; led++) {
    updateZoneOccupancy(led);
  }
}

// ==== emptying a zone ====

// Empties an LED's zone if it is occupied, ending its off delay countdown, so the zone is
// vacant at once and only the next motion within the LED's trigger distance occupies it
// again. reason starts the log line: clearZone(LED1, "http") logs
// "http: LED1 zone vacant, off delay cleared".
void clearZone(uint8_t led, const char *reason) {
  if (!zoneOccupied[led]) {
    return;
  }
  zoneOccupied[led] = false;
  const char *ledName = LED_NAMES[led];
  logMessage("%s: %s zone vacant, off delay cleared", reason, ledName);
}
