//// Automate API - LED State ////
//
// The state of a set of LEDs as the page reads it (html/core/ledstate.js), four
// fields split by "~":
//   lit~level~shown~running      "1~233~bed_leds_au~1"
//   lit      1 while any LED is lit, else 0
//   level    the brightness, 0-255, kept lit or off
//   shown    the effect selected, by the name its LEDs know it under, or
//            LED_SHOWN_COLOR for a solid colour and LED_SHOWN_NOTHING for nothing
//   running  1 while that effect animates, 0 paused or with none
// The bedroom's ambient lights answer theirs in it (bedrm.js), and so does each LED
// host (ledstatus.js), so the page has one reader for both. The room status reads it
// back for the ambient lights' status icon (RoomManager.addLeds() in rooms.js).

// what splits a state's fields, and how many it has
const LED_STATE_SEPARATOR = '~';
const LED_STATE_FIELD_COUNT = 4;

// what the shown field holds in place of an effect, for a solid colour and for nothing
const LED_SHOWN_COLOR = 'c';
const LED_SHOWN_NOTHING = '0';
// the highest brightness level
const LED_LEVEL_MAX = 255;
// a field that is 1 or 0 (lit, running)
const LED_FLAG_ON = '1';
const LED_FLAG_OFF = '0';
const LED_FLAGS = [LED_FLAG_ON, LED_FLAG_OFF];

// A flag field from true or false: ledFlag(true) -> "1"
function ledFlag(isOn) {
    if (isOn === true) {
        return LED_FLAG_ON;
    }
    return LED_FLAG_OFF;
}

/**
 * An LED state as text, for the page:
 * ledStateText({ lit: true, level: 233, shown: 'bed_leds_au', running: true }) -> "1~233~bed_leds_au~1"
 * ledStateText({ lit: true, level: 120, shown: LED_SHOWN_COLOR, running: false }) -> "1~120~c~0"
 * @param {object} state - { lit, level, shown, running }: lit and running true or false,
 *   level a whole number 0-255 (or its text, as a device wrote it), shown an effect's
 *   name or one of the constants above
 * @returns {string}
 */
function ledStateText(state) {
    const fields = [
        ledFlag(state.lit),
        String(state.level),
        state.shown,
        ledFlag(state.running)
    ];
    return fields.join(LED_STATE_SEPARATOR);
}

// Is the text a brightness level, a whole number 0-255? isLedLevel('233') -> true
function isLedLevel(levelText) {
    if (levelText.trim() === '') {
        return false;
    }
    const level = Number(levelText);
    return Number.isInteger(level) && level >= 0 && level <= LED_LEVEL_MAX;
}

/**
 * An LED state's fields from its text, the level kept as it is written, or null for
 * text that is not a state: another count of fields, a flag that is not 1 or 0, or a
 * level that is no whole number 0-255. shown is not checked: it is whatever the LEDs
 * call what they show.
 * ledStateFields("1~233~bed_leds_au~1")
 *   -> { lit: true, level: "233", shown: "bed_leds_au", running: true }
 * ledStateFields("brXmit: invalid command") -> null
 * @param {*} stateText - a device's reading
 * @returns {object|null}
 */
function ledStateFields(stateText) {
    if (typeof stateText !== 'string') {
        return null;
    }
    const fields = stateText.split(LED_STATE_SEPARATOR);
    if (fields.length !== LED_STATE_FIELD_COUNT) {
        return null;
    }
    const [lit, level, shown, running] = fields;
    const areFlagsValid = LED_FLAGS.includes(lit) && LED_FLAGS.includes(running);
    if (!areFlagsValid || !isLedLevel(level)) {
        return null;
    }
    return {
        lit: lit === LED_FLAG_ON,
        level: level,
        shown: shown,
        running: running === LED_FLAG_ON
    };
}

module.exports = {
    LED_SHOWN_COLOR,
    LED_SHOWN_NOTHING,
    LED_LEVEL_MAX,
    LED_FLAG_ON,
    LED_FLAG_OFF,
    LED_STATE_SEPARATOR,
    LED_STATE_FIELD_COUNT,
    ledStateText,
    ledStateFields
};
