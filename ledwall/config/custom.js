//// Automate Pi API - LEDwall (ledwall) ////
//
// The LEDwall's routes (registerCustomRoutes, at the end): the living room stereo's
// serial line (ztermcom, one FIFO queue), the front button, the white LED and the
// desktop PC's power relay. The installer copies this file over rpi/custom.js.

const { execFile } = require('child_process');
const util = require('util');
const { shuffleLeds } = require('./ledparser');
const { registerCommandRoute, queryText } = require('./apiroutes');

const execFileAsync = util.promisify(execFile);

const PINS = {
    whiteLed: "12",
    frontLed: "26",
    pcPower: "16"
};

const SERIAL_PORT = '/dev/ttyAMA0';

const PROCESS_TIMEOUT = 4500;
const MAX_QUEUE_SIZE = 8;

// The serial line's queue: one request at a time, at most MAX_QUEUE_SIZE waiting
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

/**
 * Formats errors thrown by Node.js child_process operations
 * @param {Error|any} error - The caught error object.
 * @param {string} [separator=' : '] - The string used to join the details.
 * @returns {string} A comprehensively formatted error string.
 */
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
async function ztermCom(cmd) {
    const executeTask = async () => {
        try { // serial transmission
            const { stdout } = await execFileAsync('/usr/bin/ztermcom', [SERIAL_PORT, cmd], { timeout: PROCESS_TIMEOUT });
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

let isPcPowerToggling = false;

// how long the PC's power button is held
const PC_POWER_PRESS_MS = 300;

// Lights the front LED, plays a Shuffle effect on the pixels and puts the LED out:
// "OK", or why the shuffle failed
async function pressFrontButton() {
    await callGPIO(PINS.frontLed, "HIGH");
    try {
        await shuffleLeds();
    } catch (error) {
        return `leds shuffle script failed: ${error.message}`;
    }
    await callGPIO(PINS.frontLed, "LOW");
    return 'OK';
}

// Sets the white LED: setWhiteLed('TOGGLE') -> "OK"
async function setWhiteLed(state) {
    await callGPIO(PINS.whiteLed, state);
    return 'OK';
}

// Presses the desktop PC's power button through its relay, one press at a time:
// "OK", or busy while a press runs
async function pressPcPower() {
    if (isPcPowerToggling) {
        return 'Server busy: PC power sequence currently active';
    }
    isPcPowerToggling = true;
    try {
        await callGPIO(PINS.pcPower, "HIGH");
        await new Promise(resolve => setTimeout(resolve, PC_POWER_PRESS_MS));
        await callGPIO(PINS.pcPower, "LOW");
    } finally {
        // released even when the GPIO request fails
        isPcPowerToggling = false;
    }
    return 'OK';
}

/**
 * Adds the LEDwall's routes to the app, every one a GET answered as JSON:
 *   /api/front-button/press        what the front button does (front_btn.sh): a Shuffle
 *   /api/white-led/on · /off · /toggle
 *   /api/serial/stereo?code=<code> a code to the living room stereo (/dev/ttyAMA0)
 *   /api/pc-power/press            presses the desktop PC's power button
 * @param {object} app - the express app
 */
function registerCustomRoutes(app) {
    registerCommandRoute(app, '/api/front-button/press', () => pressFrontButton());
    registerCommandRoute(app, '/api/white-led/on', () => setWhiteLed("HIGH"));
    registerCommandRoute(app, '/api/white-led/off', () => setWhiteLed("LOW"));
    registerCommandRoute(app, '/api/white-led/toggle', () => setWhiteLed("TOGGLE"));
    registerCommandRoute(app, '/api/serial/stereo', request => ztermCom(queryText(request, 'code')));
    registerCommandRoute(app, '/api/pc-power/press', () => pressPcPower());
}

module.exports = { registerCustomRoutes };
