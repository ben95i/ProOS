//// Automate API - LED State ////
//
// The state of a set of LEDs as the page reads it (html/core/leds.js), four fields
// split by "~", which the bedroom's ambient lights (bedrm.js) and each LED host
// (ledstatus.js) both answer in, so the page has one reader for both:
//   lit~level~shown~running      "1~233~bed_leds_au~1"
// lit and running are 1 or 0, level is the brightness kept lit or off, and shown is the
// effect selected, or LED_SHOWN_COLOR or LED_SHOWN_NOTHING. See www/CLAUDE.md, *Modules*.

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
 * An LED state as text, for the page, from { lit, level, shown, running }, lit and
 * running true or false and shown an effect's name or one of the constants above:
 * ledStateText({ lit: true, level: 233, shown: 'bed_leds_au', running: true }) -> "1~233~bed_leds_au~1"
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
 * text that is not a state (its field count, a flag or its level wrong). shown is not
 * checked, as it is whatever the LEDs call what they show.
 * ledStateFields("1~233~bed_leds_au~1")
 *   -> { lit: true, level: "233", shown: "bed_leds_au", running: true }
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
