//// Automate API - Bedroom ////
//
// The bedroom's devices, each on its own route below /api/bedrm/ (rooms.js,
// registerDeviceRoute): the hub's relays and temperature, the bed and its ambient
// lights, the PC with its display and the amp, and the relax sounds on the Bedroom Pi.
// controller.js adds the room's status and scenes from BEDRM_ROOM, and an unknown
// command answers "brXmit: invalid command". See www/CLAUDE.md, *Commands*.

const { execFile } = require('child_process');
const util = require('util');
const {
    PROCESS_TIMEOUT, DEVICE_ADDRESSES,
    callPiRoute, tableDevice, pingSwitchedDevice, RoomManager, forgetRoomStatus,
    startScene, registerDeviceRoute
} = require('./rooms');
const { registerCommandRoute, queryText, isNumeric, padOctet,
    hasCommand, processProgramError } = require('./utilities');
const { LED_SHOWN_COLOR, LED_SHOWN_NOTHING, LED_STATE_SEPARATOR, LED_STATE_FIELD_COUNT,
    ledStateText, ledStateFields } = require('./ledstate');

const execFileAsync = util.promisify(execFile);

// this room's routes start /api/bedrm/
const ROOM_ROUTE = 'bedrm';
const INVALID_COMMAND = "brXmit: invalid command";
// the answer to a level that is not a whole number 0-255
const INVALID_LEVEL = "brXmit: invalid level";

//// bedroom hub ////

// Bedroom hub commands: command -> [code, digit]. The digit is which digit of the
// three digit status answer belongs to this device, and is left out for the
// commands that do not read a status back.
const HUB_CODES = {
    brlamp1:         ["10007", "0"],
    brlamp1on:       ["10002"],
    brlamp1off:      ["10001"],

    brmacs:          ["10007", "1"],
    brmacson:        ["10004"],
    brmacsoff:       ["10003"],

    retropi:         ["10007", "2"],
    retropion:       ["10006"],
    retropioff:      ["10005"],

    roomth:          ["01005"]
};

// Bed commands sent to the hub the same way: command -> [code]. bed_leds reads the
// ambient lights' state, which is decoded before it is answered (readLightsState()),
// for the page's Ambient menu and for the room status.
const BED_CODES = {
    bed_adj_up:      ["11041"],
    bed_adj_dwn:     ["11042"],
    bed_adj_stop:    ["11043"],
    bed_adj_sts:     ["11044"],
    bed_leds:        ["11012"],
    bed_leds_rb:     ["11005"],
    bed_leds_cy:     ["11006"],
    bed_leds_sw:     ["11007"],
    bed_leds_st:     ["11008"],
    bed_leds_au:     ["11009"],
    bed_leds_cm:     ["11010"],
    bed_leds_rp:     ["11011"],
    bed_leds_off:    ["11001"],
    bed_leds_pause:  ["11002"]
};

// the command that reads the ambient lights' state
const BED_STATE = 'bed_leds';
// the lights' effects, each the BED_CODES command that starts it
const BED_EFFECT_COMMANDS = [
    'bed_leds_rb', 'bed_leds_cy', 'bed_leds_sw', 'bed_leds_st', 'bed_leds_au', 'bed_leds_cm',
    'bed_leds_rp'
];
// Every BED_CODES code is the bed board's control register, then the command's number
// as three digits: "11009" is command 9, aurora
const BED_CONTROL_REGISTER = '11';
// What the board's shown field holds in place of an effect's number, for a solid colour
// and for nothing -> what the page is told for each (ledstate.js)
const BOARD_SHOWN_FIELDS = {
    'c': LED_SHOWN_COLOR,
    '0': LED_SHOWN_NOTHING
};
const INVALID_LIGHTS_STATE = "brXmit: invalid lights state";

// the ambient lights' level: this prefix then the level as three digits, "16120"
const BED_LEVEL_SET = 'bed_leds_set';
const BED_LEVEL_CODE_PREFIX = '16';
const BED_LEVEL_MAX = 255;
// the ambient lights' colour, set by the Bedroom Pi itself
const BED_COLOR_SET = 'bed_leds_hex_set';

// A three character answer holds one digit per device, and "9" means on; digit
// says which of them was asked about. Anything else passes through.
// decodeStatusDigit('900', '0') -> "1"; decodeStatusDigit('900', '') -> "900"
function decodeStatusDigit(reply, digit) {
    if (digit === '') {
        return reply;
    }
    if (reply && reply.length === 1) {
        return reply;
    }
    if (reply && reply.length === 3) {
        const digitIndex = parseInt(digit);
        if (reply[digitIndex] === "9") {
            return "1";
        }
        return "0";
    }
    return `invalid response: ${reply}`;
}

// Sends one code to the hub over the Bedroom Pi's serial line, decoding the given
// digit of a status answer: sendHubCode('10007', '0') -> "1"
async function sendHubCode(code, digit = '') {
    const reply = await callPiRoute(DEVICE_ADDRESSES.brpi, 'serial/hub', { code: code });
    return decodeStatusDigit(reply, digit);
}

// sendHubCommand('brlamp1on') -> the hub's reply to the desk lamp's on code
const sendHubCommand = tableDevice(HUB_CODES, INVALID_COMMAND, ([code, digit]) =>
    sendHubCode(code, digit || ''));

// What the ambient lights show, for the page, from the board's shown field: the command
// that starts the effect the board names by number, or the LED state's own field for a
// solid colour or nothing. null for a field that names none of them.
// shownOnLights('9') -> "bed_leds_au"; shownOnLights('77') -> null
function shownOnLights(boardShown) {
    if (hasCommand(BOARD_SHOWN_FIELDS, boardShown)) {
        return BOARD_SHOWN_FIELDS[boardShown];
    }
    if (!isNumeric(boardShown)) {
        return null;
    }
    const commandNumber = Number(boardShown);
    const effectCode = BED_CONTROL_REGISTER + padOctet(commandNumber);
    const effectCommand = BED_EFFECT_COMMANDS.find(command => BED_CODES[command][0] === effectCode);
    if (effectCommand === undefined) {
        return null;
    }
    return effectCommand;
}

// Decodes the bed board's lights state into the page's LED state (ledstate.js), its
// shown field named by shownOnLights(). A reply without a state's fields passes through
// as it came, and one whose fields do not check out is answered as invalid.
// decodeLightsState('1~233~9~1') -> "1~233~bed_leds_au~1" (aurora running)
function decodeLightsState(reply) {
    if (typeof reply !== 'string') {
        return reply;
    }
    const replyFields = reply.split(LED_STATE_SEPARATOR);
    if (replyFields.length !== LED_STATE_FIELD_COUNT) {
        return reply;
    }
    const boardState = ledStateFields(reply);
    let shown = null;
    if (boardState !== null) {
        shown = shownOnLights(boardState.shown);
    }
    if (shown === null) {
        return `${INVALID_LIGHTS_STATE}: ${reply}`;
    }
    return ledStateText({
        lit: boardState.lit,
        level: boardState.level,
        shown: shown,
        running: boardState.running
    });
}

// Reads the ambient lights' state from the bed board, decoded for the page's Ambient
// menu (html/apps/bedrm.js) and for the room status (bedroomStatus()):
// await readLightsState() -> "1~233~bed_leds_au~1"
async function readLightsState() {
    const [stateCode] = BED_CODES[BED_STATE];
    const boardReply = await sendHubCode(stateCode);
    return decodeLightsState(boardReply);
}

// sendBedCommand('bed_leds_rb'); sendBedCommand('bed_leds_set', '120');
// sendBedCommand('bed_leds_hex_set', 'ff8800'); sendBedCommand('bed_leds') ->
// "1~233~bed_leds_au~1"
async function sendBedCommand(command, value = '') {
    if (command === BED_STATE) {
        return await readLightsState();
    }
    if (hasCommand(BED_CODES, command)) {
        const [code] = BED_CODES[command];
        return await sendHubCode(code);
    }
    if (command === BED_LEVEL_SET) {
        // The level makes up the code's last three digits, so anything but a whole number
        // 0-255 would send the hub another code, and no value at all would turn the lights off.
        const level = Number(value);
        const levelIsValid = isNumeric(value) && level >= 0 && level <= BED_LEVEL_MAX;
        if (!levelIsValid) {
            return INVALID_LEVEL;
        }
        const levelCode = BED_LEVEL_CODE_PREFIX + padOctet(level);
        return await sendHubCode(levelCode);
    }
    if (command === BED_COLOR_SET) {
        return await callPiRoute(DEVICE_ADDRESSES.brpi, 'bed/leds/color', { value: value });
    }
    return INVALID_COMMAND;
}

// The hub's devices that share one status code, each reading its own digit of
// the three digit answer (HUB_CODES).
const HUB_STATUS_DEVICES = ['brlamp1', 'brmacs', 'retropi'];

// Reads the hub's shared status code once and decodes every device's digit from it,
// so the serial line carries one request rather than one per device.
// -> { brlamp1: "1", brmacs: "0", retropi: "0" }, each as sendHubCommand() answers it
async function bedroomHubStatus() {
    const statusCode = HUB_CODES[HUB_STATUS_DEVICES[0]][0];
    const reply = await sendHubCode(statusCode);
    const states = {};
    HUB_STATUS_DEVICES.forEach(device => {
        const digit = HUB_CODES[device][1];
        states[device] = decodeStatusDigit(reply, digit);
    });
    return states;
}

//// bedroom PC ////

// The PC's own API (brpc/config/nodeapi/controller.js): its sleep, which puts the display
// in standby first, turning the display on and putting it in standby, and the display's
// brightness, read as 1-100 or 0 while it is in standby, and set as 1-100, which turns it
// neither on nor off
const PC_SLEEP_ROUTE = 'pc/sleep';
const PC_DISPLAY_ON_ROUTE = 'display/power/on';
const PC_DISPLAY_OFF_ROUTE = 'display/power/off';
const PC_DISPLAY_BRIGHTNESS_ROUTE = 'display/brightness';

// the page's sliders run 0-255, the display's brightness 1-100
const PAGE_LEVEL_MAX = 255;
const DISPLAY_LEVEL_MIN = 1;
const DISPLAY_LEVEL_MAX = 100;
// how many brightness levels the display has above its lowest, which the slider spans
const DISPLAY_LEVEL_SPAN = DISPLAY_LEVEL_MAX - DISPLAY_LEVEL_MIN;
// the brightness the PC answers while its display is in standby
const DISPLAY_STANDBY_LEVEL = 0;
// the display's field of the PC with its display (readPcAndDisplay())
const DISPLAY_ON = "1";
const DISPLAY_STANDBY = "0";

// Asks the bedroom PC to sleep, its display in standby
async function sleepBedroomPc() {
    return await callPiRoute(DEVICE_ADDRESSES.brpc, PC_SLEEP_ROUTE);
}

// Wakes the bedroom PC over the LAN: "OK", or the failure's text.
async function wakeBedroomPc() {
    try {
        await execFileAsync('/usr/bin/wakeonlan', [DEVICE_ADDRESSES.brpc_mac], { timeout: PROCESS_TIMEOUT });
        return "OK";
    } catch (error) {
        return processProgramError(error);
    }
}

// How long the menu waits for the display's brightness, in (ms). brpc answers the level it
// last knew within 600 ms, so only a display it knows nothing of yet takes longer.
const DISPLAY_ANSWER_LIMIT = 800;
const DISPLAY_SLOW = "brXmit: display slow to answer";

// The display's brightness from brpc: await readDisplayBrightness() -> "60", "0" while it
// is off, or text when there is no answer in time. brpc finishes a read given up on here,
// so the next one has its answer.
async function readDisplayBrightness() {
    let answerTimer = null;
    const answerLimit = new Promise(resolve => {
        answerTimer = setTimeout(() => resolve(DISPLAY_SLOW), DISPLAY_ANSWER_LIMIT);
    });
    const reading = callPiRoute(DEVICE_ADDRESSES.brpc, PC_DISPLAY_BRIGHTNESS_ROUTE, null, '');
    const brightness = await Promise.race([reading, answerLimit]);
    clearTimeout(answerTimer);
    return brightness;
}

// True once the PC's display is on, which is a few seconds after a waking PC is back on
// the network (brpc's display-wake.service)
async function displayIsOn() {
    const brightness = await readDisplayBrightness();
    return isNumeric(brightness) && Number(brightness) > DISPLAY_STANDBY_LEVEL;
}

// How long the PC and its display may take to wake, and the PC to go to sleep, in (ms)
const PC_WAKE_LIMIT = 60000;
const PC_SLEEP_LIMIT = 30000;

// The PC's state is a ping, or "waking" / "sleeping" while it changes; on wakes it over
// the LAN, off asks it to sleep, each only when the state would change (rooms.js).
// sendPcPowerCommand('brpc') -> "1"
const sendPcPowerCommand = pingSwitchedDevice({
    address: DEVICE_ADDRESSES.brpc,
    stateCommand: 'brpc',
    onCommand: 'brpcon',
    offCommand: 'brpcoff',
    turnOn: wakeBedroomPc,
    turnOff: sleepBedroomPc,
    wakeLimit: PC_WAKE_LIMIT,
    sleepLimit: PC_SLEEP_LIMIT,
    isReady: displayIsOn,
    repeatTurnOn: true,
    invalid: INVALID_COMMAND
});

// The page's 0-255 as the display's 1-100, the bottom of the slider its lowest brightness:
// displayLevel(153) -> 60; displayLevel(0) -> 1; displayLevel(255) -> 100
function displayLevel(pageLevel) {
    const levelFraction = pageLevel / PAGE_LEVEL_MAX;
    const levelsAboveLowest = Math.round(levelFraction * DISPLAY_LEVEL_SPAN);
    return DISPLAY_LEVEL_MIN + levelsAboveLowest;
}

// The display's 1-100 as the page's 0-255, which displayLevel() turns back into it:
// pageLevelOf(60) -> 152; pageLevelOf(1) -> 0; pageLevelOf(100) -> 255
function pageLevelOf(brightness) {
    const levelsAboveLowest = brightness - DISPLAY_LEVEL_MIN;
    const levelFraction = levelsAboveLowest / DISPLAY_LEVEL_SPAN;
    return Math.round(levelFraction * PAGE_LEVEL_MAX);
}

// The PC with its display, "state~level~display": 1 while the PC is awake, then the
// display's brightness as the page's level and 1 for a display that is on ("1~152~1"),
// "1~~0" in standby, "1~~" when it is not known, "0~~" asleep, or "waking" / "sleeping"
// while the PC changes. See www/CLAUDE.md, *Commands*.
async function readPcAndDisplay() {
    const pcState = await sendPcPowerCommand('brpc');
    if (pcState === "0") {
        return "0~~";
    }
    if (pcState !== "1") {
        return pcState;
    }
    const brightness = await readDisplayBrightness();
    if (!isNumeric(brightness)) {
        return "1~~";
    }
    if (Number(brightness) === DISPLAY_STANDBY_LEVEL) {
        return `1~~${DISPLAY_STANDBY}`;
    }
    const pageLevel = pageLevelOf(Number(brightness));
    return `1~${pageLevel}~${DISPLAY_ON}`;
}

// Turns the PC's display on, and puts it in standby, the PC staying awake: "1" · "0"
async function turnDisplayOn() {
    return await callPiRoute(DEVICE_ADDRESSES.brpc, PC_DISPLAY_ON_ROUTE, null, '');
}
async function turnDisplayOff() {
    return await callPiRoute(DEVICE_ADDRESSES.brpc, PC_DISPLAY_OFF_ROUTE, null, '');
}

// Turns the PC and its display on: wakes a sleeping PC, which turns its display on itself
// as it wakes (brpc's display-wake.service), or turns on the display of one awake.
async function turnOnPcAndDisplay() {
    const pcState = await sendPcPowerCommand('brpc');
    if (pcState === "1") {
        return await turnDisplayOn();
    }
    return await sendPcPowerCommand('brpcon');
}

// Sets the display's brightness from the page's 0-255: setPcBrightness('153') -> "60".
// It turns the display neither on nor off (brpc_displayon and brpc_displayoff do), and
// the bottom of the slider is the display's lowest brightness.
async function setPcBrightness(value) {
    if (!isNumeric(value)) {
        return "brXmit: non-numeric value";
    }
    const pageLevel = Number(value);
    if (pageLevel < 0 || pageLevel > PAGE_LEVEL_MAX) {
        return "brXmit: out-of-range value";
    }
    const brightness = displayLevel(pageLevel);
    return await callPiRoute(DEVICE_ADDRESSES.brpc, PC_DISPLAY_BRIGHTNESS_ROUTE, { value: brightness }, '');
}

// PC commands: brpc_dual is the PC with its display (the page's TV menu), brpc_display
// the display alone, on or in standby, and any other command the PC's power alone
// (sendPcPowerCommand).
// sendPcCommand('brpc_dual') -> "1~152~1"; sendPcCommand('brpc_dual_set', '153') -> "60"
async function sendPcCommand(command, value = '') {
    switch (command) {
        case 'brpc_dual':
            return await readPcAndDisplay();
        case 'brpc_dualon':
            return await turnOnPcAndDisplay();
        case 'brpc_dualoff':
            return await sendPcPowerCommand('brpcoff');
        case 'brpc_dual_set':
            return await setPcBrightness(value);
        case 'brpc_displayon':
            return await turnDisplayOn();
        case 'brpc_displayoff':
            return await turnDisplayOff();
        default:
            return await sendPcPowerCommand(command);
    }
}

//// amp ////

// Amp commands: the page's command -> the Bedroom Pi's route (brpi/config/custom.js)
const AMP_ROUTES = {
    'ampstate':      'amp/power',
    'ampstateon':    'amp/power/on',
    'ampstateoff':   'amp/power/off',
    'amptogglepwr':  'amp/power/toggle',
    'ampon-lastin':  'amp/power/on-last-input',
    'inputstate':    'amp/input',
    'opt-a':         'amp/input/opt-a',
    'opt-b':         'amp/input/opt-b',
    'coaxial':       'amp/input/coaxial',
    'aux':           'amp/input/aux',
    'volstate':      'amp/volume',
    'volup':         'amp/volume/up',
    'voldwn':        'amp/volume/down',
    'volmute':       'amp/volume/mute'
};

// sendAmpCommand('volup') -> the amp's volume after
const sendAmpCommand = tableDevice(AMP_ROUTES, INVALID_COMMAND, route =>
    callPiRoute(DEVICE_ADDRESSES.brpi, route));

//// relax sounds ////

// the Bedroom Pi's answer to a relax play or stop that worked
const RELAX_OK = 'OK';
// How long the Bedroom Pi is given to answer a play (in ms): it reads the sound's file
// from the files server, switches the amp over serial and waits for its player to run
const RELAX_PLAY_LIMIT = 8000;

// Plays a sound on the Bedroom Pi (brpi/config/custom.js) and answers the Pi's answer:
// "OK", or why the sound does not play. Once it plays, the PC is put to sleep with
// its display, without waiting for it. playRelax('rain') -> "OK"
async function playRelax(sound) {
    const piAnswer = await callPiRoute(DEVICE_ADDRESSES.brpi, 'relax/play', { sound: sound }, '',
        RELAX_PLAY_LIMIT);
    if (piAnswer === RELAX_OK) {
        startScene([sendPcCommand("brpcoff")]);
    }
    return piAnswer;
}

// Stops the sound playing: stopRelax() -> "OK"
async function stopRelax() {
    return await callPiRoute(DEVICE_ADDRESSES.brpi, 'relax/stop', null, '');
}

// What the Bedroom Pi's player does, for the room status: "1~rain" playing, "0" stopped,
// "starting~rain" on its way to playing
async function relaxStatus() {
    return await callPiRoute(DEVICE_ADDRESSES.brpi, 'relax/status', null, '');
}

//// status and scenes ////

// Reads every bedroom device at once and answers { devices }, each device under the
// id its button on the page names (html/apps/bedrm.js). The ambient lights are read as
// their LED state, so their button shows an effect running apart from lit.
async function bedroomStatus() {
    const [bedhub, amblight, bedtv, amp, relax] = await Promise.all([
        bedroomHubStatus(),
        readLightsState(),
        sendPcCommand("brpc"),
        sendAmpCommand("ampstate"),
        relaxStatus()
    ]);
    const room = new RoomManager();
    room.addLeds('ambient', 'Ambient Light', amblight);
    room.addDevice('amp', 'Audio System', amp);
    room.addDevice('desk-lamp', 'Desk Lamp', bedhub.brlamp1);
    room.addDevice('retropi', 'RetroPi TV', bedhub.retropi);
    room.addDevice('tv', 'Bedroom TV', bedtv);
    room.addDevice('macs', 'Vintage Macs', bedhub.brmacs);
    room.addPlayer('relax', 'Relax Sounds', relax);
    return room.getData();
}

// The room's scenes, each started without waiting, answering "OK"
const BEDRM_SCENES = {
    'on': () => startScene([
        sendBedCommand("bed_leds_rb"),
        sendHubCommand("brlamp1on"),
        sendHubCommand("retropion"),
        sendHubCommand("brmacson"),
        sendPcCommand("brpcon"),
        sendAmpCommand("ampstateon")
    ]),
    'off': () => startScene([
        sendBedCommand("bed_leds_off"),
        sendHubCommand("brlamp1off"),
        sendHubCommand("retropioff"),
        sendHubCommand("brmacsoff"),
        sendPcCommand("brpcoff"),
        sendAmpCommand("ampstateoff")
    ]),
    'lights-on': () => startScene([
        sendHubCommand("brlamp1on"),
        sendBedCommand("bed_leds_rb")
    ]),
    'lights-off': () => startScene([
        sendHubCommand("brlamp1off"),
        sendBedCommand("bed_leds_off")
    ])
};

// What controller.js needs of the room: its route, status and scenes
const BEDRM_ROOM = {
    route: ROOM_ROUTE,
    readStatus: bedroomStatus,
    scenes: BEDRM_SCENES
};

// Adds a relax route, which drops the shared room statuses as every command does, and
// again once the Bedroom Pi has answered, as a status read meanwhile says the player is
// still starting:
// registerRelaxRoute(app, 'stop', () => stopRelax())
function registerRelaxRoute(app, action, answerRequest) {
    registerCommandRoute(app, `/api/${ROOM_ROUTE}/relax/${action}`, async request => {
        forgetRoomStatus();
        try {
            return await answerRequest(request);
        } finally {
            forgetRoomStatus();
        }
    });
}

// Adds the bedroom's device and relax routes to the app (listed at the top of the file).
function registerBedrmRoutes(app) {
    registerDeviceRoute(app, ROOM_ROUTE, 'hub', sendHubCommand);
    registerDeviceRoute(app, ROOM_ROUTE, 'bed', sendBedCommand);
    registerDeviceRoute(app, ROOM_ROUTE, 'pc', sendPcCommand);
    registerDeviceRoute(app, ROOM_ROUTE, 'amp', sendAmpCommand);
    registerRelaxRoute(app, 'play', request => playRelax(queryText(request, 'sound')));
    registerRelaxRoute(app, 'stop', () => stopRelax());
}

module.exports = { BEDRM_ROOM, registerBedrmRoutes };
