// The LED commands of a LED Pi, passed on to pixelserver (rpi/effects/pixelserver.cpp),
// which runs the effects and the videos, keeps what the pixels show, and holds the
// brightness and the speed. Its control API is on 127.0.0.1:7892 (controlserver.h).
// The effects Shuffle picks from, as opts.json lists them. The server picks
// from the same list in its own copy, so both pick from one list.
const { LED_SHUFFLE } = require('./options');

const PIXELSERVER_URL = "http://127.0.0.1:7892";
// Long enough for a switch, which waits for the effect before to stop.
const PIXELSERVER_TIMEOUT = 3000; // in (ms)
const PIXELSERVER_DOWN = "pixelserver not answering";
const LEVEL_PATTERN = /^\d+$/;

// What fc_status answers while pixelserver does not answer.
const STATUS_UNKNOWN = { effect: null, state: "off", color: null, brightness: null, speed: null };

// pixelserver's levels, each 0-255, set with <parameter>=. The speed's top, 255,
// is real speed and 0 the slowest (rpi/effects/effectspeed.h).
const LEVEL_PARAMETERS = {
    brightness: "b",
    speed: "s"
};

// the brightness's and the speed's set commands, each followed by _<level>
const BRIGHTNESS_SET_MARKER = 'fc_set';
const SPEED_SET_MARKER = 'fc_speed_set';

function logInternalError(functionName, errorMessage, identifier) {
    console.error(`${functionName}: ${errorMessage}, ${identifier}`);
}

// Asks pixelserver for a route and answers its text, or null when it does not answer:
// askPixelserver("/levels") -> "175~255"
// askPixelserver("/play", { name: "maze" }) -> "Binary Effect: maze"
async function askPixelserver(route, queryValues = null) {
    let requestUrl = `${PIXELSERVER_URL}${route}`;
    if (queryValues !== null) {
        requestUrl = `${requestUrl}?${new URLSearchParams(queryValues).toString()}`;
    }
    try {
        const pixelserverResponse = await fetch(requestUrl, { signal: AbortSignal.timeout(PIXELSERVER_TIMEOUT) });
        return await pixelserverResponse.text();
    } catch (requestError) {
        logInternalError("askPixelserver", "no answer", route);
        return null;
    }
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

// Splits a command at a marker it keeps:
// parseInputData('fc_set_120') -> { var1: 'fc_set', var2: '120' }
// parseInputData('maze')       -> { var1: 'maze', var2: '' }
function parseInputData(input, marker = BRIGHTNESS_SET_MARKER) {
  const idx = input.indexOf(marker);
  if (idx !== -1) {
    const var1 = input.slice(0, idx + marker.length);       // includes marker
    const var2 = input.slice(idx + marker.length + 1);      // skip marker + "_"
    return { var1, var2 };
  }
  return { var1: input, var2: '' };
}

// Runs one LED command and answers as the website expects:
//   OPCLEDparser(baseWWW, "maze")            -> "Binary Effect: maze"
//   OPCLEDparser(baseWWW, "hex", "ff8800")   -> "Set Color to #: ff8800"
//   OPCLEDparser(baseWWW, "fc_set_120")      -> "fc ok"
//   OPCLEDparser(baseWWW, "fc_status")       -> { effect, state, color, brightness, speed }
async function OPCLEDparser(baseWWW, CommandIn = "", secondaryArgument = "") {
    const parsedOut = parseInputData(CommandIn);
    const effectCommand = parsedOut.var1;

    if (effectCommand === "") return "no effect command";

    if (effectCommand === "pause" || effectCommand === "stop") {
        const controlReply = await askPixelserver(`/${effectCommand}`);
        return controlReply === null ? PIXELSERVER_DOWN : controlReply;
    }

    if (effectCommand === "fc_status") {
        return await readLedStatus();
    }

    // fc_leds -> "175~255" (brightness~speed); fc_set_<0-255> sets the brightness
    if (effectCommand === "fc_leds") {
        return await readControlLevels();
    }
    if (effectCommand === BRIGHTNESS_SET_MARKER) {
        return await setLevel(LEVEL_PARAMETERS.brightness, parsedOut.var2);
    }
    // fc_speed_set_<0-255> sets the effect speed, 255 real speed
    const speedCommand = parseInputData(CommandIn, SPEED_SET_MARKER);
    if (speedCommand.var1 === SPEED_SET_MARKER) {
        return await setLevel(LEVEL_PARAMETERS.speed, speedCommand.var2);
    }

    if (effectCommand === "shuffle") {
        if (LED_SHUFFLE.length === 0) {
            return "shuffle error";
        }
        const randomIndex = Math.floor(Math.random() * LED_SHUFFLE.length);
        const selectedEffect = LED_SHUFFLE[randomIndex];
        return await OPCLEDparser(baseWWW, selectedEffect, secondaryArgument);
    }

    // A video of that name, an effect, or hex with its colour: pixelserver tells them apart.
    let playValues = { name: effectCommand, color: secondaryArgument };
    if (effectCommand === "textscroll") {
        playValues = { name: effectCommand, ...textScrollValues(secondaryArgument) };
    }
    const playReply = await askPixelserver("/play", playValues);
    return playReply === null ? PIXELSERVER_DOWN : playReply;
}

module.exports = { OPCLEDparser };
