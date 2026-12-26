//// Automate Pi API - Bedroom Pi (brpi) ////
//
// The Bedroom Pi's routes (registerCustomRoutes, at the end): the amp on /dev/ttyUSB0,
// the bedroom hub on /dev/ttyAMA0 (both through ztermcom, one FIFO queue), the relax
// sounds (relaxrun.sh) and the activity LED, flashed on every request. The installer
// copies this file over rpi/custom.js.

const { execFile } = require('child_process');
const util = require('util');
const execFileAsync = util.promisify(execFile);
// the relax sounds, as opts.json lists them: [{ command, name }]
const { RELAX_SOUNDS } = require('./options');
const { registerCommandRoute, queryText } = require('./apiroutes');

const PROCESS_TIMEOUT = 4500;
const MAX_QUEUE_SIZE = 8;

const USB_SERIAL = '/dev/ttyUSB0';
const HW_SERIAL = '/dev/ttyAMA0';

const LED_PIN = 12; // GPIO LED
const LED_FLASH_TIME = 80; // in (ms)
let isLEDflashing = false;

const SUDO = '/usr/bin/sudo';
const ZTERM = '/usr/bin/ztermcom';

const RELAX_CMD = '/opt/rpi/relaxrun.sh';
const RELAX_MENU_TAG = 'relaxmenu';
const RELAX_ACTIVE_TAG = 'relaxactive';
const RELAX_STOP_ROW = 'stop|relaxstop|Stop';

// Currently running relaxrun.sh command (arg2), or null when nothing is running.
let relaxState = null;

const fifoQueue = [];
let isQueueProcessing = false;

async function processQueue() {
    if (isQueueProcessing) return;
    isQueueProcessing = true;
    while (fifoQueue.length > 0) {
        const { executeTask, resolve, reject } = fifoQueue.shift();
        try {
            resolve(await executeTask());
        } catch (error) {
            reject(error);
        }
    }
    isQueueProcessing = false;
}

function enqueueTask(executeTask) {
    return new Promise((resolve, reject) => {
        if (fifoQueue.length >= MAX_QUEUE_SIZE) {
            return reject(new Error("Server busy: serial queue limit reached"));
        }
        fifoQueue.push({ executeTask, resolve, reject });
        processQueue();
    });
}

function processProgramError(error, separator = ' : ') {
    if (!error) return 'Unknown error occurred';
    if (typeof error === 'string') return error;
    const stderr = (typeof error.stderr === 'string' ? error.stderr : '').trim();
    const stdout = (typeof error.stdout === 'string' ? error.stdout : '').trim(); 
    const code = error.code || 'UNKNOWN';
    const signal = error.signal || 'NONE';
    const baseMessage = (error.message || '').trim();
    return [
        `Command failed with code ${code} (Signal: ${signal})`,
        baseMessage ? `Message: ${baseMessage}` : null,
        stderr ? `stderr: ${stderr}` : null,
        stdout ? `stdout: ${stdout}` : null
    ].filter(Boolean).join(separator);
}

// FIFO queue
async function ztermCom(port, cmd) {
    const executeTask = async () => {
        try { // serial transmission
            const { stdout } = await execFileAsync(ZTERM, [port, cmd], { timeout: PROCESS_TIMEOUT });
            return stdout;
        } catch (error) {
            return processProgramError(error);
        }
    };
    return enqueueTask(executeTask);
}

async function callGPIO(pin, state) {
    try {
        await fetch(`http://127.0.0.1:8770/gpio?pin=${pin}&state=${state}`, { 
            signal: AbortSignal.timeout(500) 
        });
    } catch (error) {
        console.error(`GPIO request failed for pin ${pin}: ${error.message}`);
    }
}

async function flashLED() {
    if (isLEDflashing) return;
    isLEDflashing = true;
    await callGPIO(LED_PIN, "HIGH");
    await new Promise(resolve => setTimeout(resolve, LED_FLASH_TIME));
    await callGPIO(LED_PIN, "LOW");
    isLEDflashing = false;
}

function padOctet(value) {
  return String(value).padStart(3, "0");
}

function hexToRgb(hex_in) {
  const hex = hex_in.replace(/^#/, '');
  return { 
    red: padOctet(parseInt(hex.substring(0, 2), 16)), 
    green: padOctet(parseInt(hex.substring(2, 4), 16)), 
    blue: padOctet(parseInt(hex.substring(4, 6), 16)) 
  };
}

// --- relax menu / state -----------------------------------------------------

// Is cmd one of the relax sounds in opts.json? With none listed, playback is
// not blocked on it.
function isKnownRelaxCommand(cmd) {
    if (RELAX_SOUNDS.length === 0) return true;
    return RELAX_SOUNDS.some(sound => sound.command === cmd);
}

// Stops relaxrun.sh and clears the tracked state. State is cleared on failure
// too, so a bad/absent process can never leave the UI stuck showing "active".
async function stopRelax() {
    try {
        await execFileAsync(SUDO, [RELAX_CMD, 'stop'], { timeout: PROCESS_TIMEOUT });
        return { ok: true };
    } catch (error) {
        return { ok: false, error: error.message };
    } finally {
        relaxState = null;
    }
}

// Enforces a single running instance: any existing sound is stopped first.
async function startRelax(cmd) {
    if (relaxState !== null) {
        const stopped = await stopRelax();
        if (!stopped.ok) {
            return `Failed to stop running relaxrun: ${stopped.error}`;
        }
    }
    try {
        const { stdout } = await execFileAsync(SUDO, [RELAX_CMD, cmd], { timeout: PROCESS_TIMEOUT });
        relaxState = cmd;
        return stdout;
    } catch (error) {
        relaxState = null; // not running
        return `relaxrun failed: ${error.message}`;
    }
}

// COMMAND|relaxmenu|DISPLAY_NAME (or relaxactive for the running command).
// When one of the menu commands is active, "stop|relaxstop|Stop" is prepended.
function relaxDisplayMenu() {
    if (RELAX_SOUNDS.length === 0) return 'no relax sounds in opts.json';
    const lines = RELAX_SOUNDS.map(({ command, name }) =>
        `${command}|${command === relaxState ? RELAX_ACTIVE_TAG : RELAX_MENU_TAG}|${name}`);
    if (RELAX_SOUNDS.some(({ command }) => command === relaxState)) {
        lines.unshift(RELAX_STOP_ROW);
    }
    return lines.join('\n');
}

// ---------------------------------------------------------------------------

const optAMode = async () => await ztermCom(USB_SERIAL, "02002");
const coaxMode = async () => await ztermCom(USB_SERIAL, "02003");
const powerStatus = async () => await decodeComResp(USB_SERIAL, "01005");
const onLastInput = async () => await ztermCom(USB_SERIAL, "01001");

async function decodeComResp(port, cmd) {
    const ttyRaw = await ztermCom(port, cmd);
    const firstDelim = ttyRaw.indexOf('|');
    const lastDelim = ttyRaw.lastIndexOf('|');
    if (firstDelim !== -1 && lastDelim !== -1 && firstDelim !== lastDelim) {
        const ttyOut = ttyRaw.substring(firstDelim + 1, lastDelim);
        if (ttyOut.length === 1) return ttyOut;
    }
    return "invalid response: " + ttyRaw;
}

//// routes ////

// the amp's inputs: route name -> its serial code
const AMP_INPUT_CODES = {
    'opt-a': '02002',
    'opt-b': '02001',
    'coaxial': '02003',
    'aux': '02004'
};

// the amp's volume: route name -> its serial code
const AMP_VOLUME_CODES = {
    'up': '03002',
    'down': '03003',
    'mute': '03001'
};

// the bedroom hub's bed board (BedroomHubExt) commands that are one serial code
// each: route below /api/bed -> its serial code
const BED_ROUTE_CODES = {
    // strip effects
    'leds/effect/stars': '11008',
    'leds/effect/aurora': '11009',
    'leds/effect/lava': '11010',
    // general-purpose inputs: all four, then ports #1 and #2
    'inputs': '11050',
    'inputs/1/tip': '11051',
    'inputs/1/ring': '11052',
    'inputs/2/tip': '11053',
    'inputs/2/ring': '11054',
    // general-purpose outputs, port #4: read state, high, low, toggle
    'outputs/4/tip': '11063',
    'outputs/4/tip/high': '11061',
    'outputs/4/tip/low': '11062',
    'outputs/4/tip/toggle': '11064',
    'outputs/4/ring': '11073',
    'outputs/4/ring/high': '11071',
    'outputs/4/ring/low': '11072',
    'outputs/4/ring/toggle': '11074'
};

// the ambient lights' power limit: reads the limit in use
const BED_POWER_LIMIT_READ_CODE = '11024';

// the ambient lights' power limit: percent -> the serial code that sets it
const BED_POWER_LIMIT_SET_CODES = {
    '50': '11021',
    '90': '11022',
    '100': '11023'
};

// Reads the ambient lights' power limit, or with a value sets it (saved in the board's
// EEPROM). Any value but 50, 90 or 100 is refused and nothing is sent:
// bedPowerLimit('') -> the board's "50", "90" or "100"; bedPowerLimit('90') -> its
// "BHE: OK"; bedPowerLimit('75') -> 'power-limit: invalid value "75", use one of 50, 90, 100'
async function bedPowerLimit(percent) {
    if (percent === '') {
        return await ztermCom(HW_SERIAL, BED_POWER_LIMIT_READ_CODE);
    }
    const isKnownPercent = Object.hasOwn(BED_POWER_LIMIT_SET_CODES, percent);
    if (!isKnownPercent) {
        const allowedPercents = Object.keys(BED_POWER_LIMIT_SET_CODES).join(', ');
        return `power-limit: invalid value "${percent}", use one of ${allowedPercents}`;
    }
    const setCode = BED_POWER_LIMIT_SET_CODES[percent];
    return await ztermCom(HW_SERIAL, setCode);
}

// Turns the amp off and stops the relax sound: "OK", or why the sound did not stop
async function ampPowerOff() {
    await ztermCom(USB_SERIAL, "01002");
    const stopped = await stopRelax();
    if (!stopped.ok) {
        return `Failed to stop relaxrun: ${stopped.error}`;
    }
    return "OK";
}

// Turns the amp off (stopping the relax sound) when it is on, or on at its last
// input when it is off: "OK"
async function ampPowerToggle() {
    if (await powerStatus() === "1") {
        await ztermCom(USB_SERIAL, "01002");
        await stopRelax();
    } else {
        await onLastInput();
    }
    return "OK";
}

// Sets the ambient lights' colour on the bedroom hub, one channel at a time:
// setBedColor('ff8800'); answers nothing
async function setBedColor(hexColor) {
    const color = hexToRgb(hexColor);
    await ztermCom(HW_SERIAL, `12${padOctet(color.red)}`);
    await ztermCom(HW_SERIAL, `13${padOctet(color.green)}`);
    await ztermCom(HW_SERIAL, `14${padOctet(color.blue)}`);
}

// Plays a relax sound from opts.json, switching the amp to the coaxial input (or on
// at it): playRelax('rain') -> relaxrun.sh's answer
async function playRelax(sound) {
    const requested = String(sound || "").trim();
    if (!requested) {
        return "relax: no sound specified";
    }
    if (!isKnownRelaxCommand(requested)) {
        return `relax: unknown sound "${requested}"`;
    }
    if (await powerStatus() === "1") {
        await coaxMode();
    } else {
        await ztermCom(USB_SERIAL, "01003");
    }
    return await startRelax(requested);
}

// Stops the relax sound and goes back to the first optical input: "OK"
async function stopRelaxSound() {
    const stopped = await stopRelax();
    if (!stopped.ok) {
        return `Failed to stop relaxrun: ${stopped.error}`;
    }
    await optAMode();
    return "OK";
}

// Adds a route of this Pi; every request flashes the activity LED first:
// registerBedroomPiRoute(app, '/api/amp/power', () => powerStatus())
function registerBedroomPiRoute(app, routePath, answerRequest) {
    registerCommandRoute(app, routePath, request => {
        flashLED();
        return answerRequest(request);
    });
}

/**
 * Adds the Bedroom Pi's routes to the app, every one a GET answered as JSON:
 *   /api/amp/power                       "1" on, "0" off
 *   /api/amp/power/on · /off · /toggle · /on-last-input
 *   /api/amp/input                       the live input's code
 *   /api/amp/input/<opt-a|opt-b|coaxial|aux>
 *   /api/amp/volume                      the volume
 *   /api/amp/volume/<up|down|mute>       the volume after
 *   /api/bed/leds/color?value=<RRGGBB>   the ambient lights' colour, on the bedroom hub
 *   /api/bed/leds/effect/<stars|aurora|lava>   starts a strip effect
 *   /api/bed/leds/power-limit            the strip's power limit: 50, 90 or 100
 *   /api/bed/leds/power-limit?value=<50|90|100>   sets it (kept in the board's EEPROM)
 *   /api/bed/inputs                      the four inputs, e.g. 1101 (1 high, 0 low)
 *   /api/bed/inputs/<1|2>/<tip|ring>     one input: 1 high, 0 low
 *   /api/bed/outputs/4/<tip|ring>        one output's state: 1 high, 0 low
 *   /api/bed/outputs/4/<tip|ring>/<high|low|toggle>   sets it
 *   /api/relax/menu                      the sounds as menu rows
 *   /api/relax/play?sound=<sound>        plays one
 *   /api/relax/stop                      stops it
 *   /api/serial/hub?code=<code>          a code to the bedroom hub (/dev/ttyAMA0)
 *   /api/serial/amp?code=<code>          a code to the amp (/dev/ttyUSB0)
 * @param {object} app - the express app
 */
function registerCustomRoutes(app) {
    registerBedroomPiRoute(app, '/api/amp/power', () => powerStatus());
    registerBedroomPiRoute(app, '/api/amp/power/on', () => ztermCom(USB_SERIAL, "01004"));
    registerBedroomPiRoute(app, '/api/amp/power/off', () => ampPowerOff());
    registerBedroomPiRoute(app, '/api/amp/power/toggle', () => ampPowerToggle());
    registerBedroomPiRoute(app, '/api/amp/power/on-last-input', () => onLastInput());
    registerBedroomPiRoute(app, '/api/amp/input', () => ztermCom(USB_SERIAL, "01006"));
    Object.entries(AMP_INPUT_CODES).forEach(([input, code]) => {
        registerBedroomPiRoute(app, `/api/amp/input/${input}`, () => ztermCom(USB_SERIAL, code));
    });
    registerBedroomPiRoute(app, '/api/amp/volume', () => ztermCom(USB_SERIAL, "01007"));
    Object.entries(AMP_VOLUME_CODES).forEach(([step, code]) => {
        registerBedroomPiRoute(app, `/api/amp/volume/${step}`, () => ztermCom(USB_SERIAL, code));
    });
    registerBedroomPiRoute(app, '/api/bed/leds/color', request => setBedColor(queryText(request, 'value')));
    Object.entries(BED_ROUTE_CODES).forEach(([bedRoute, code]) => {
        registerBedroomPiRoute(app, `/api/bed/${bedRoute}`, () => ztermCom(HW_SERIAL, code));
    });
    registerBedroomPiRoute(app, '/api/bed/leds/power-limit', request => bedPowerLimit(queryText(request, 'value')));
    registerBedroomPiRoute(app, '/api/relax/menu', () => relaxDisplayMenu());
    registerBedroomPiRoute(app, '/api/relax/play', request => playRelax(queryText(request, 'sound')));
    registerBedroomPiRoute(app, '/api/relax/stop', () => stopRelaxSound());
    registerBedroomPiRoute(app, '/api/serial/hub', request => ztermCom(HW_SERIAL, queryText(request, 'code')));
    registerBedroomPiRoute(app, '/api/serial/amp', request => ztermCom(USB_SERIAL, queryText(request, 'code')));
}

module.exports = { registerCustomRoutes };
