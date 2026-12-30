//// Automate API - LED Pixels (Pi) ////
//
// A Pi's LED routes, every one a GET answered as JSON (apiroutes.js), passed on to
// pixelserver (rpi/effects/pixelserver.cpp), which runs the effects and the videos,
// keeps what the pixels show, and holds the brightness and the speed. Its control
// API is on 127.0.0.1:7892 (controlserver.h). The server sends every LED host the
// same routes (www/nodeapi/ledparser.js), which this file replaces on a Pi:
//   /api/leds/play/<effect>[?value=]   plays an effect or a video, or with textscroll
//                                      the text scroller (its settings in value):
//                                      "Binary Effect: maze"
//   /api/leds/shuffle                  plays one effect from ledShuffle in opts.json
//   /api/leds/stop · /api/leds/pause   stops or pauses the pixels
//   /api/leds/color?value=<RRGGBB>     shows a colour: "Set Color to #: ff8800"
//   /api/leds/brightness?value=<0-255> · /api/leds/speed?value=<0-255>
//                                      "fc ok", or "fc error"; the speed's 255 is
//                                      real speed and 0 the slowest
//   /api/leds/levels                   "<brightness>~<speed>": "175~255"
//   /api/leds/status                   { effect, state, color, brightness, speed }
//   /api/leds/hosts/status             what the pixels show, for this Pi's own page's
//                                      Pixels buttons (ledstatus.js), in the form the
//                                      server answers every host in, this Pi the one
//                                      host: { hosts: [{ name, value, unanswered }] }
// The effects Shuffle picks from are the same list the server picks from.
const os = require('os');
const { LED_SHUFFLE } = require('./options');
const { registerCommandRoute, queryText } = require('./apiroutes');
const { checkedHostStatus, answeredHostRow, failedHostRow } = require('./ledstatus');

const PIXELSERVER_URL = "http://127.0.0.1:7892";
// Long enough for a switch, which waits for the effect before to stop.
const PIXELSERVER_TIMEOUT = 3000; // in (ms)
const PIXELSERVER_DOWN = "pixelserver not answering";
const LEVEL_PATTERN = /^\d+$/;

// What the status route answers while pixelserver does not answer.
const STATUS_UNKNOWN = { effect: null, state: "off", color: null, brightness: null, speed: null };

// pixelserver's levels, each 0-255, set with <parameter>=. The speed's top, 255, is
// real speed and 0 the slowest (rpi/effects/effectspeed.h).
const LEVEL_PARAMETERS = {
    brightness: "b",
    speed: "s"
};

// the effect name pixelserver shows a colour under
const COLOR_EFFECT = "hex";
// the effect whose value holds the text scroller's settings
const TEXT_SCROLL_EFFECT = "textscroll";

function logInternalError(functionName, errorMessage, identifier) {
    console.error(`${functionName}: ${errorMessage}, ${identifier}`);
}

// Asks pixelserver for a route and answers its text, or null when it does not answer:
// askPixelserver("/levels") -> "175~255"
// askPixelserver("/play", { name: "maze" }) -> "Binary Effect: maze"
async function askPixelserver(route, queryValues = null) {
    let requestUrl = `${PIXELSERVER_URL}${route}`;
    if (queryValues !== null) {
        const queryString = new URLSearchParams(queryValues).toString();
        requestUrl = `${requestUrl}?${queryString}`;
    }
    try {
        const pixelserverResponse = await fetch(requestUrl, { signal: AbortSignal.timeout(PIXELSERVER_TIMEOUT) });
        return await pixelserverResponse.text();
    } catch (requestError) {
        logInternalError("askPixelserver", "no answer", route);
        return null;
    }
}

// Asks pixelserver for a control route and answers its reply, or PIXELSERVER_DOWN:
// controlPixels("/stop") -> "stopped"
async function controlPixels(route, queryValues = null) {
    const controlReply = await askPixelserver(route, queryValues);
    if (controlReply === null) {
        return PIXELSERVER_DOWN;
    }
    return controlReply;
}

// Sets one level: setLevel(LEVEL_PARAMETERS.speed, "64") -> "fc ok",
// or "fc error" when the level is not a number or pixelserver does not take it.
async function setLevel(levelParameter, levelText) {
    if (!LEVEL_PATTERN.test(levelText)) {
        return "fc error";
    }
    const levelValues = {};
    levelValues[levelParameter] = levelText;
    const setReply = await askPixelserver("/set", levelValues);
    if (setReply === null) {
        return "fc error";
    }
    return "fc ok";
}

// The status, the brightness and the speed, for the server's Pixels window:
//   { effect: "maze", state: "active", color: null, brightness: 128, speed: 255 }
//   { effect: null, state: "color", color: "FF8800", brightness: 255, speed: 40 }
// Off with no levels while pixelserver does not answer.
async function readLedStatus() {
    const statusText = await askPixelserver("/status");
    if (statusText === null) {
        return STATUS_UNKNOWN;
    }
    try {
        return JSON.parse(statusText);
    } catch (parseError) {
        logInternalError("readLedStatus", "unreadable status", statusText);
        return STATUS_UNKNOWN;
    }
}

// This Pi's row of the hosts' status, as the one host: its LED state, or that
// pixelserver does not answer, which the page reads again before it shows a failure.
// readHostsStatus() -> { hosts: [{ name: 'ledwall', value: '1~128~maze~1', unanswered: false }] }
async function readHostsStatus() {
    const hostName = os.hostname();
    const hostStatus = checkedHostStatus(await readLedStatus());
    if (hostStatus === null) {
        return { hosts: [failedHostRow(hostName, PIXELSERVER_DOWN, true)] };
    }
    return { hosts: [answeredHostRow(hostName, hostStatus)] };
}

// The Control menu's levels, brightness then speed, as text: "175~255", or "~"
// while pixelserver does not answer.
async function readControlLevels() {
    const levelsText = await askPixelserver("/levels");
    if (levelsText === null) {
        return "~";
    }
    return levelsText.trim();
}

// The text scroller's settings, sent as URL-safe base64 of "message|color|font|speed"
// with @ for =. A missing part is passed on as "undefined", as it was to the program:
// textScrollValues("SGl8ZmYwMDAwfDV4N3wxMg@@") -> { text: "Hi", color: "ff0000", font: "5x7", speed: "12" }
function textScrollValues(encodedSettings) {
    const standardBase64 = encodedSettings.replace(/-/g, "+").replace(/_/g, "/").replace(/@/g, "=");
    const decodedSettings = Buffer.from(standardBase64, 'base64').toString('utf8');
    const settingParts = decodedSettings.split("|");
    return {
        text: String(settingParts[0]),
        color: String(settingParts[1]),
        font: String(settingParts[2]),
        speed: String(settingParts[3])
    };
}

// Plays an effect, a video of that name, or a colour (COLOR_EFFECT with its colour):
// pixelserver tells them apart. The text scroller's value is its settings.
// playEffect("maze") -> "Binary Effect: maze"
// playEffect("hex", "ff8800") -> "Set Color to #: ff8800"
async function playEffect(effect, value = "") {
    if (effect === "") {
        return "no effect command";
    }
    let playValues = { name: effect, color: value };
    if (effect === TEXT_SCROLL_EFFECT) {
        playValues = { name: effect, ...textScrollValues(value) };
    }
    return await controlPixels("/play", playValues);
}

/**
 * Plays one effect from ledShuffle in opts.json, as the LEDwall's front button does:
 * shuffleLeds() -> "Binary Effect: noise", or "shuffle error" with no list.
 * @param {string} value - passed on with the effect, '' for none
 * @returns {Promise<string>}
 */
async function shuffleLeds(value = "") {
    if (LED_SHUFFLE.length === 0) {
        return "shuffle error";
    }
    const randomIndex = Math.floor(Math.random() * LED_SHUFFLE.length);
    const selectedEffect = LED_SHUFFLE[randomIndex];
    return await playEffect(selectedEffect, value);
}

/**
 * Adds the LED routes (listed at the top of the file) to the app.
 * @param {object} app - the express app
 */
function registerLedRoutes(app) {
    registerCommandRoute(app, '/api/leds/play/:effect', request => {
        return playEffect(request.params.effect, queryText(request, 'value'));
    });
    registerCommandRoute(app, '/api/leds/shuffle', request => shuffleLeds(queryText(request, 'value')));
    registerCommandRoute(app, '/api/leds/stop', () => controlPixels("/stop"));
    registerCommandRoute(app, '/api/leds/pause', () => controlPixels("/pause"));
    registerCommandRoute(app, '/api/leds/color', request => {
        return playEffect(COLOR_EFFECT, queryText(request, 'value'));
    });
    registerCommandRoute(app, '/api/leds/brightness', request => {
        return setLevel(LEVEL_PARAMETERS.brightness, queryText(request, 'value'));
    });
    registerCommandRoute(app, '/api/leds/speed', request => {
        return setLevel(LEVEL_PARAMETERS.speed, queryText(request, 'value'));
    });
    registerCommandRoute(app, '/api/leds/levels', () => readControlLevels());
    registerCommandRoute(app, '/api/leds/status', () => readLedStatus());
    registerCommandRoute(app, '/api/leds/hosts/status', () => readHostsStatus());
}

module.exports = { registerLedRoutes, shuffleLeds };
