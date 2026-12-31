//// Automate API - LED Pixels Status ////
//
// What the server's and a Pi's LED routes share (ledparser.js, rpi/ledparser.js): the
// check of a status pixelserver gave, and the rows of /api/leds/hosts/status, which the
// page's Pixels buttons and menus read. A host that gave its status has its LED state
// (ledstate.js) as its value and its speed, and one that gave none has the reason:
//   { name: 'LEDwall', value: '1~128~maze~1', speed: 255, unanswered: false }
//   { name: 'Kitchen', value: 'No answer from Kitchen', unanswered: true }
// See www/CLAUDE.md, *Routes*.

const { LED_SHOWN_COLOR, LED_SHOWN_NOTHING, LED_LEVEL_MAX,
    ledStateText } = require('./ledstate');

// what a host's status (pixelserver's, rpi/effects/effectrunner.h) may say it shows
const HOST_STATE_OFF = "off";
const HOST_STATE_ACTIVE = "active";
const HOST_STATE_PAUSED = "paused";
const HOST_STATE_COLOR = "color";
const HOST_STATES = [HOST_STATE_OFF, HOST_STATE_ACTIVE, HOST_STATE_PAUSED, HOST_STATE_COLOR];
const HOST_EFFECT_PATTERN = /^[A-Za-z0-9_-]+$/; // an effect name, as in LED_EFFECTS in html/core/opts.js
const HOST_COLOR_PATTERN = /^[0-9A-F]{6}$/;
// what the LED state names an effect whose name the host did not give
const UNNAMED_EFFECT = "effect";

// a level a host answered, 0-255, or null for none: hostLevel(128) -> 128
function hostLevel(level) {
    const isLevel = Number.isInteger(level) && level >= 0 && level <= LED_LEVEL_MAX;
    if (isLevel) {
        return level;
    }
    return null;
}

/**
 * Checks a status a host gave, so only these values ever go further, effect, color and
 * speed null where the host gives none. Answers null for anything that is not a status
 * with a state and a brightness, as a Pi's is while its pixelserver does not answer.
 *   { effect: "maze", state: "active", color: null, brightness: 128, speed: 255 }
 */
function checkedHostStatus(status) {
    if (status === null || typeof status !== 'object') {
        return null;
    }
    const brightness = hostLevel(status.brightness);
    const speed = hostLevel(status.speed);
    if (brightness === null || !HOST_STATES.includes(status.state)) {
        return null;
    }
    let effect = null;
    if (typeof status.effect === 'string' && HOST_EFFECT_PATTERN.test(status.effect)) {
        effect = status.effect;
    }
    let color = null;
    if (typeof status.color === 'string' && HOST_COLOR_PATTERN.test(status.color)) {
        color = status.color;
    }
    return { effect, state: status.state, color, brightness, speed };
}

// What a host shows, as the LED state's shown field: its effect's name while one
// is active or paused, the colour's field for a colour, nothing's when off.
// shownOnHost({ state: 'paused', effect: 'maze' }) -> "maze"
function shownOnHost(hostStatus) {
    if (hostStatus.state === HOST_STATE_OFF) {
        return LED_SHOWN_NOTHING;
    }
    if (hostStatus.state === HOST_STATE_COLOR) {
        return LED_SHOWN_COLOR;
    }
    if (hostStatus.effect === null) {
        return UNNAMED_EFFECT;
    }
    return hostStatus.effect;
}

// A checked host status as an LED state: lit while the host shows something, whatever
// its brightness, as pixelserver's least light is never dark (MIN_LUMINANCE_FLOOR in
// rpi/effects/pixeloutput.h), and running while the host is active.
// hostLedState({ effect: 'maze', state: 'active', color: null, brightness: 128, speed: 255 })
//   -> "1~128~maze~1"
function hostLedState(hostStatus) {
    return ledStateText({
        lit: hostStatus.state !== HOST_STATE_OFF,
        level: hostStatus.brightness,
        shown: shownOnHost(hostStatus),
        running: hostStatus.state === HOST_STATE_ACTIVE
    });
}

/**
 * The row of a host that gave its status (checkedHostStatus()): its LED state, and
 * its speed for the Controls menu's slider, which the LED state does not hold.
 * answeredHostRow('LEDwall', status)
 *   -> { name: 'LEDwall', value: '1~128~maze~1', speed: 255, unanswered: false }
 */
function answeredHostRow(hostName, hostStatus) {
    return {
        name: hostName,
        value: hostLedState(hostStatus),
        speed: hostStatus.speed,
        unanswered: false
    };
}

/**
 * The row of a host that gave no status, with the reason, unanswered true when the
 * host did not answer, which the page reads again before it shows a failure:
 * failedHostRow('Kitchen', 'No answer from Kitchen', true)
 *   -> { name: 'Kitchen', value: 'No answer from Kitchen', unanswered: true }
 */
function failedHostRow(hostName, reason, unanswered) {
    return {
        name: hostName,
        value: reason,
        unanswered: unanswered
    };
}

module.exports = {
    hostLevel,
    checkedHostStatus,
    answeredHostRow,
    failedHostRow
};
