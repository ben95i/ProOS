//// Automate API - Bedroom ////
//
// The bedroom's devices, each on its own route (rooms.js, registerDeviceRoute):
//   GET /api/bedrm/hub/<command>          the bedroom hub's relays (desk lamp, TV, Macs,
//                                         RetroPi) and its temperature, over the
//                                         Bedroom Pi's serial line
//   GET /api/bedrm/bed/<command>[?value=] the bed's motor and LED strip
//   GET /api/bedrm/pc/<command>           the bedroom PC: ping, wake-on-LAN, sleep
//   GET /api/bedrm/amp/<command>          the amp, through the Bedroom Pi's own routes
// and the relax sounds on the Bedroom Pi:
//   GET /api/bedrm/relax/menu             the sounds as menu rows
//   GET /api/bedrm/relax/play?sound=      plays one, turns the TV off, sleeps the PC
//   GET /api/bedrm/relax/stop             stops it
// controller.js adds the room's status (/api/bedrm/status) and scenes
// (/api/bedrm/scenes/<scene>) from BEDRM_ROOM. An unknown command answers
// "brXmit: invalid command".

const { execFile } = require('child_process');
const util = require('util');
const {
    PROCESS_TIMEOUT, DEVICE_ADDRESSES, padOctet, processProgramError, hasCommand,
    callPiRoute, RoomManager, forgetRoomStatus, startScene, registerDeviceRoute
} = require('./rooms');
const { registerCommandRoute, queryText } = require('./apiroutes');
const { localPing } = require('./ping');

const execFileAsync = util.promisify(execFile);

// this room's routes start /api/bedrm/
const ROOM_ROUTE = 'bedrm';
const INVALID_COMMAND = "brXmit: invalid command";

//// bedroom hub ////

// Bedroom hub commands: command -> [code, digit]. The digit is which digit of the
// three digit status answer belongs to this device, and is left out for the
// commands that do not read a status back.
const HUB_CODES = {
    brtv:            ["11033", "0"],
    brtvoff:         ["11032"],
    brtvon:          ["11031"],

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

// Bed commands sent to the hub the same way: command -> [code]
const BED_CODES = {
    bed_adj_up:      ["11041"],
    bed_adj_dwn:     ["11042"],
    bed_adj_stop:    ["11043"],
    bed_adj_sts:     ["11044"],
    bed_leds:        ["11004"],
    bed_leds_sts:    ["11003"],
    bed_leds_rb:     ["11005"],
    bed_leds_cy:     ["11006"],
    bed_leds_sw:     ["11007"],
    bed_leds_off:    ["11001"],
    bed_leds_pause:  ["11002"]
};

// the bed strip's level: this prefix then the level as three digits, "16120"
const BED_LEVEL_SET = 'bed_leds_set';
const BED_LEVEL_CODE_PREFIX = '16';
// the bed strip's colour, set by the Bedroom Pi itself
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

// sendHubCommand('brtvon') -> the hub's reply to the TV's on code
async function sendHubCommand(command) {
    if (!hasCommand(HUB_CODES, command)) {
        return INVALID_COMMAND;
    }
    const [code, digit] = HUB_CODES[command];
    return await sendHubCode(code, digit || '');
}

// sendBedCommand('bed_leds_rb'); sendBedCommand('bed_leds_set', '120');
// sendBedCommand('bed_leds_hex_set', 'ff8800')
async function sendBedCommand(command, value = '') {
    if (hasCommand(BED_CODES, command)) {
        const [code] = BED_CODES[command];
        return await sendHubCode(code);
    }
    if (command === BED_LEVEL_SET) {
        const levelCode = BED_LEVEL_CODE_PREFIX + padOctet(value);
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

// Asks the bedroom PC to sleep, through its own API (brpc/config/nodeapi/controller.js)
async function sleepBedroomPc() {
    return await callPiRoute(DEVICE_ADDRESSES.brpc, 'pc/sleep');
}

// The PC's state is a ping; on wakes it over the LAN, off asks it to sleep, each
// only when the ping says the state would change.
// sendPcCommand('brpc') -> "1"
async function sendPcCommand(command) {
    const pcAddress = DEVICE_ADDRESSES.brpc;
    switch (command) {
        case "brpc":
            return await localPing(pcAddress);
        case "brpcoff":
            if (await localPing(pcAddress) === "1") {
                return await sleepBedroomPc();
            }
            return `${pcAddress} is already offline`;
        case "brpcon":
            if (await localPing(pcAddress) === "1") {
                return `${pcAddress} is already online`;
            }
            try {
                await execFileAsync('/usr/bin/wakeonlan', [DEVICE_ADDRESSES.brpc_mac], { timeout: PROCESS_TIMEOUT });
                return "OK";
            } catch (error) {
                return processProgramError(error);
            }
        default:
            return INVALID_COMMAND;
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
async function sendAmpCommand(command) {
    if (!hasCommand(AMP_ROUTES, command)) {
        return INVALID_COMMAND;
    }
    return await callPiRoute(DEVICE_ADDRESSES.brpi, AMP_ROUTES[command]);
}

//// relax sounds ////

// The sounds as menu rows, "<command>|relaxmenu|<name>" (brpi/config/custom.js)
async function relaxMenu() {
    return await callPiRoute(DEVICE_ADDRESSES.brpi, 'relax/menu', null, '');
}

// Plays a sound, turns the TV off and sleeps the PC, without waiting: playRelax('rain') -> "OK"
function playRelax(sound) {
    return startScene([
        callPiRoute(DEVICE_ADDRESSES.brpi, 'relax/play', { sound: sound }),
        sendHubCommand("brtvoff"),
        sleepBedroomPc()
    ]);
}

// Stops the sound playing: stopRelax() -> "OK"
async function stopRelax() {
    return await callPiRoute(DEVICE_ADDRESSES.brpi, 'relax/stop', null, '');
}

//// status and scenes ////

// Reads every bedroom device at once and answers { roomState, devices }.
async function bedroomStatus() {
    const [hubStates, bedLeds, tv, pc, amp] = await Promise.all([
        bedroomHubStatus(),
        sendBedCommand("bed_leds_sts"),
        sendHubCommand("brtv"),
        sendPcCommand("brpc"),
        sendAmpCommand("ampstate")
    ]);
    const room = new RoomManager();
    room.addDevice('Desk Lamp', hubStates.brlamp1);
    room.addDevice('Bed Lights', bedLeds);
    room.addDevice('RetroPi TV', hubStates.retropi);
    room.addDevice('Vintage Macs', hubStates.brmacs);
    room.addDevice('Bedroom TV', tv);
    room.addDevice('Bedroom PC', pc);
    room.addDevice('Audio System', amp);
    room.updateRoomState();
    return room.getData();
}

// The room's scenes, each started without waiting, answering "OK"
const BEDRM_SCENES = {
    'on': () => startScene([
        sendBedCommand("bed_leds_rb"),
        sendHubCommand("brlamp1on"),
        sendHubCommand("retropion"),
        sendHubCommand("brmacson"),
        sendHubCommand("brtvon"),
        sendPcCommand("brpcon"),
        sendAmpCommand("ampstateon")
    ]),
    'off': () => startScene([
        sendBedCommand("bed_leds_off"),
        sendHubCommand("brlamp1off"),
        sendHubCommand("retropioff"),
        sendHubCommand("brmacsoff"),
        sendHubCommand("brtvoff"),
        sleepBedroomPc(),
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

// Adds a relax route, which drops the shared room statuses as every command does:
// registerRelaxRoute(app, 'stop', () => stopRelax())
function registerRelaxRoute(app, action, answerRequest) {
    registerCommandRoute(app, `/api/${ROOM_ROUTE}/relax/${action}`, request => {
        forgetRoomStatus();
        return answerRequest(request);
    });
}

// Adds the bedroom's device and relax routes to the app (listed at the top of the file).
function registerBedrmRoutes(app) {
    registerDeviceRoute(app, ROOM_ROUTE, 'hub', sendHubCommand);
    registerDeviceRoute(app, ROOM_ROUTE, 'bed', sendBedCommand);
    registerDeviceRoute(app, ROOM_ROUTE, 'pc', sendPcCommand);
    registerDeviceRoute(app, ROOM_ROUTE, 'amp', sendAmpCommand);
    registerRelaxRoute(app, 'menu', () => relaxMenu());
    registerRelaxRoute(app, 'play', request => playRelax(queryText(request, 'sound')));
    registerRelaxRoute(app, 'stop', () => stopRelax());
}

module.exports = { BEDRM_ROOM, registerBedrmRoutes };
