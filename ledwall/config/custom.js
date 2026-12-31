//// Automate Pi API - LEDwall (ledwall) ////
//
// The LEDwall's routes (registerCustomRoutes, at the end): the living room stereo's
// serial line (ztermcom, one FIFO queue), the front button, the white LED and the
// desktop PC's power relay. The installer copies this file over rpi/custom.js.

const { shuffleLeds } = require('./ledparser');
const { registerCommandRoute, queryText, sendSerialCode, serialTaskQueue,
    callGPIO } = require('./utilities');

const PINS = {
    whiteLed: "12",
    frontLed: "26",
    pcPower: "16"
};

const SERIAL_PORT = '/dev/ttyAMA0';

const MAX_QUEUE_SIZE = 8;

// The serial line's queue: one request at a time, at most MAX_QUEUE_SIZE waiting
const enqueueTask = serialTaskQueue(MAX_QUEUE_SIZE);

// Sends one serial code to the stereo in the line's turn, and answers its reply, or why
// the send failed: ztermCom('01005') -> "1"
async function ztermCom(cmd) {
    return enqueueTask(() => sendSerialCode(SERIAL_PORT, cmd));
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
