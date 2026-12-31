//// Automate API - Shared Room Code ////
//
// What the room modules (livingrm.js, bedrm.js, bathrm.js) share: the device
// addresses, the calls to Pico controllers and to other Automate devices, the room
// status, and the routes a room's devices are reached on. Imports go downwards only:
// controller.js -> livingrm.js, bedrm.js, bathrm.js -> rooms.js -> utilities.js, which
// holds the helpers any module may need (isNumeric, hasCommand, localPing ...).

const { registerCommandRoute, queryText, heldReads, isNumeric, hasCommand,
    localPing } = require('./utilities');
const { ledStateFields } = require('./ledstate');

// every device call gives up after this long
const PROCESS_TIMEOUT = 3000; // in (ms)

// The devices the rooms reach, by name
const DEVICE_ADDRESSES = {
    lrthermo1: "192.168.1.3",
    lrxmit: "192.168.1.12",
    desk: "192.168.1.14",
    brpi: "192.168.1.15",
    brpc: "192.168.1.17",
    brpc_mac: "90:2e:16:46:86:43",
    lrmlamp1: "192.168.1.18",
    bthrlight1: "192.168.1.21"
};

// A Pico controller's port; it answers http://<host>:4000/api?<command>,,<value>~
const PICO_PORT = 4000;
// Another Automate device's port (a Pi or the bedroom PC), answering /api/<route>
const AUTOMATE_DEVICE_PORT = 80;

//// device calls ////

// Unescapes a device's answer and, when a delimiter is given, answers what sits
// between its first and last occurrence:
// extractResponse('"|1|"', '|') -> "1"; extractResponse('"a\\nb"', '') -> "a\nb"
function extractResponse(text, delimiter) {
    if (!text) {
        return text;
    }
    const unescaped = text.replace(/\\n|[\\"]/g, match => match === '\\n' ? '\n' : '');
    if (delimiter === '') {
        return unescaped;
    }
    const first = unescaped.indexOf(delimiter);
    if (first === -1) {
        return unescaped;
    }
    const last = unescaped.lastIndexOf(delimiter);
    if (last > first) {
        return unescaped.substring(first + 1, last);
    }
    return unescaped.substring(first + 1);
}

// Asks a device's URL and answers its text, or the failure as text, giving up after
// answerLimit ms (PROCESS_TIMEOUT unless given):
// commonAPIRequest('http://192.168.1.18:4000/api?4,,0~') -> "1~128"
async function commonAPIRequest(address, delimiter = '', answerLimit = PROCESS_TIMEOUT) {
    try {
        const response = await fetch(address, { signal: AbortSignal.timeout(answerLimit) });
        if (!response.ok) {
            return "commonAPIRequest: invalid response";
        }
        const answerText = await response.text();
        return extractResponse(answerText, delimiter);
    } catch (error) {
        return "commonAPIRequest exception: " + error.message;
    }
}

// The address of one Pico command: picoAddress('192.168.1.21', '2', '4')
// -> "http://192.168.1.21:4000/api?2,,4~"
function picoAddress(target, picoCommand, picoValue) {
    return `http://${target}:${PICO_PORT}/api?${picoCommand},,${picoValue}~`;
}

// Sends one command to a Pico and answers its reply on one line:
// callPico(DEVICE_ADDRESSES.lrmlamp1, '4', '0') -> "1~128"
async function callPico(target, picoCommand, picoValue = '') {
    if (picoCommand === "") {
        return "callPico: argument cannot be empty";
    }
    const response = await commonAPIRequest(picoAddress(target, picoCommand, picoValue));
    return response.replaceAll('\n', '');
}

// As callPico(), but keeps the lines of a multi-line reply (a log or a status)
async function callPicoText(target, picoCommand, picoValue = '') {
    if (picoCommand === "") {
        return "callPicoText: argument cannot be empty";
    }
    const response = await commonAPIRequest(picoAddress(target, picoCommand, picoValue));
    return response.trimEnd();
}

// Sends one command from a Pico code table to the Pico at target, caller naming the
// room in an error. A null table value is the page's (the "_set" commands), refused here
// unless a whole number of up to 4 digits, so an empty one never reaches the Pico as 0.
// sendPicoCode(["3", null, callPico], DEVICE_ADDRESSES.bthrlight1, '128', 'bthrXmit')
async function sendPicoCode(codes, target, value, caller) {
    const [picoCommand, fixedValue, reader] = codes;
    let picoValue = fixedValue;
    if (picoValue === null) {
        if (!isNumeric(value)) {
            return `${caller}: non-numeric value`;
        }
        const number = Number(value);
        const outOfRange = number < 0 || number > 9999;
        if (outOfRange) {
            return `${caller}: out-of-range value`;
        }
        picoValue = String(number);
    }
    return await reader(target, picoCommand, picoValue);
}

// A device driven by a code table: answers a send function that looks the page's
// command up in the table and hands its entry and the ?value= to act, an unknown
// command answering invalid.
// tableDevice(STEREO_CODES, INVALID_COMMAND, code => callPiRoute(…, { code }))
function tableDevice(table, invalid, act) {
    return async function sendCommand(command, value = '') {
        if (!hasCommand(table, command)) {
            return invalid;
        }
        return await act(table[command], value);
    };
}

// What a PC-style device's state command answers, in place of the ping, from the moment
// it is told to turn on or off until it has: pings alone would show it off for the
// seconds it takes to wake, and on while it goes to sleep.
const PC_WAKING = 'waking';
const PC_SLEEPING = 'sleeping';

// How long a PC's state read waits for its ping, in (sec), which is how long a PC that
// is off takes to show as off. The on and off commands wait the longer time of
// localPing() (utilities.js), as they act on the answer.
const PC_STATE_PING_WAIT = "0.35";

// how the calls below word a command that never reached its device
const FAILED_REPLY = /^(commonAPIRequest|Command failed)/;

// A PC-style device driven by a ping and two actions: its state command answers "1",
// "0", or "waking" / "sleeping" while a change is under way, and its on and off act only
// when the ping says the state would change. See www/CLAUDE.md, *PC power*.
// pingSwitchedDevice({ address, stateCommand: 'brpc', turnOn, turnOff, … }) -> async (command) => reply
function pingSwitchedDevice(device) {
    // the change under way, { state: PC_WAKING or PC_SLEEPING, endsAt }, or null
    let powerChange = null;
    // the newest on or off command's check, which the next command and any state read
    // wait for, so two commands at once never both act
    let lastCheck = Promise.resolve();

    // the change under way, or null once its time is over
    function currentChange() {
        if (powerChange !== null && Date.now() >= powerChange.endsAt) {
            powerChange = null;
        }
        return powerChange;
    }

    // Notes a change as begun when the ping says the state would change, or answers why
    // not: { change, refusal }, one of them null
    async function beginChange(newState, limit) {
        const isOnline = await localPing(device.address) === "1";
        const runningChange = currentChange();
        if (runningChange !== null && runningChange.state === newState) {
            return { change: null, refusal: `${device.address} is already ${newState}` };
        }
        if (newState === PC_WAKING && isOnline) {
            return { change: null, refusal: `${device.address} is already online` };
        }
        if (newState === PC_SLEEPING && !isOnline) {
            return { change: null, refusal: `${device.address} is already offline` };
        }
        powerChange = { state: newState, endsAt: Date.now() + limit };
        return { change: powerChange, refusal: null };
    }

    // Runs an on or off command: switchPower(PC_WAKING, device.wakeLimit, device.turnOn).
    // One that did not reach the PC leaves no change behind.
    async function switchPower(newState, limit, act) {
        const check = lastCheck.then(() => beginChange(newState, limit));
        lastCheck = check.catch(() => {});
        const { change, refusal } = await check;
        if (refusal !== null) {
            return refusal;
        }
        const reply = await act();
        const hasFailed = FAILED_REPLY.test(String(reply));
        if (hasFailed && powerChange === change) {
            powerChange = null;
        }
        return reply;
    }

    // True once the change under way is done, by the ping (and isReady for a waking PC)
    async function changeIsDone(change, isOnline) {
        if (change.state === PC_SLEEPING) {
            return !isOnline;
        }
        if (!isOnline) {
            return false;
        }
        if (device.isReady) {
            return await device.isReady();
        }
        return true;
    }

    // the state command's answer: "1", "0", "waking" or "sleeping"
    async function readState() {
        await lastCheck;
        const pingState = await localPing(device.address, PC_STATE_PING_WAIT);
        const change = currentChange();
        if (change === null) {
            return pingState;
        }
        const isOnline = pingState === "1";
        if (await changeIsDone(change, isOnline)) {
            if (powerChange === change) {
                powerChange = null;
            }
            return pingState;
        }
        const sendAgain = device.repeatTurnOn === true && change.state === PC_WAKING && !isOnline;
        if (sendAgain) {
            // not waited for: a failure only means the next check sends it again
            device.turnOn().catch(() => {});
        }
        return change.state;
    }

    return async function sendCommand(command) {
        switch (command) {
            case device.stateCommand:
                return await readState();
            case device.offCommand:
                return await switchPower(PC_SLEEPING, device.sleepLimit, device.turnOff);
            case device.onCommand:
                return await switchPower(PC_WAKING, device.wakeLimit, device.turnOn);
            default:
                return device.invalid;
        }
    };
}

// Asks another Automate device (a Pi or the bedroom PC) for one of its routes and
// answers its reply: what sits between its first and last "|" (the serial replies), or
// with delimiter '' all of it. A slow route is given its own answerLimit in ms.
// callPiRoute(DEVICE_ADDRESSES.brpi, 'serial/hub', { code: '10007' }) -> "900"
async function callPiRoute(target, route, queryValues = null, delimiter = '|', answerLimit = PROCESS_TIMEOUT) {
    let address = `http://${target}:${AUTOMATE_DEVICE_PORT}/api/${route}`;
    if (queryValues !== null) {
        const queryString = new URLSearchParams(queryValues).toString();
        address = `${address}?${queryString}`;
    }
    return await commonAPIRequest(address, delimiter, answerLimit);
}

//// room status ////

// The first field of a player's reading (RoomManager.addPlayer()) -> its status, and
// its change while it is on its way to playing. As a PC waking, a player still
// starting counts as off.
const PLAYER_STATES = {
    '1':      { status: true,  change: null },
    '0':      { status: false, change: null },
    starting: { status: false, change: 'starting' }
};

// What a set of LEDs' device says as its change while it is lit with no effect running
// (RoomManager.addLeds()): it holds a still picture, a colour or an effect paused
const LEDS_CHANGE_PAUSED = 'paused';

// What a reading holds, wherever in it, when its device did not answer: a device call
// that failed or timed out, and ztermcom's line for a serial device that sent no reply
// within its wait, as a stereo does while it starts up or shuts down.
const NO_ANSWER_TEXTS = [
    'commonAPIRequest exception',
    'Max response wait time exceeded'
];

// True for a reading that says its device did not answer, which the page reads again
// before it shows a failure (a device's unanswered, html/core/status.js):
// isNoAnswer('commonAPIRequest exception: fetch failed') -> true
// isNoAnswer('Command failed … Max response wait time exceeded (800 ms) …') -> true
// isNoAnswer('lrXmit: invalid command') -> false
function isNoAnswer(value) {
    const text = String(value);
    return NO_ANSWER_TEXTS.some(noAnswerText => text.includes(noAnswerText));
}

// Collects the devices of one room for its status, each under the id a button on the
// page names to show its status icon. A reading of 0 is off, a whole number on, and
// anything else unknown, marked unanswered when isNoAnswer() says so.
class RoomManager {
    constructor() {
        this.devices = [];
    }

    // addDevice('floor-lamp', 'Floor Lamp', '1')
    //   -> { id: 'floor-lamp', name: 'Floor Lamp', value: '1', status: true, unanswered: false }
    addDevice(id, name, value) {
        let deviceStatus = null;
        // a waking PC is still off, and one going to sleep still on
        if (value === 0 || value === '0' || value === PC_WAKING) {
            deviceStatus = false;
        } else if (isNumeric(value) || value === PC_SLEEPING) {
            deviceStatus = true;
        }
        const isUnanswered = deviceStatus === null && isNoAnswer(value);
        this.devices.push({
            id: id,
            name: name,
            value: value,
            status: deviceStatus,
            unanswered: isUnanswered
        });
    }

    // Adds a player, whose reading is "1~<what it plays>" while it plays, "0" while
    // stopped, and "starting~<what>" on its way to playing, which its device says as
    // change. See www/CLAUDE.md, *Device status icons*, *Kinds*.
    // addPlayer('relax', 'Relax Sounds', 'starting~rain')
    //   -> { id: 'relax', ..., status: false, unanswered: false, change: 'starting' }
    addPlayer(id, name, value) {
        const [playerState] = String(value).split('~');
        let playerStatus = null;
        let playerChange = null;
        if (hasCommand(PLAYER_STATES, playerState)) {
            playerStatus = PLAYER_STATES[playerState].status;
            playerChange = PLAYER_STATES[playerState].change;
        }
        const isUnanswered = playerStatus === null && isNoAnswer(value);
        this.devices.push({
            id: id,
            name: name,
            value: value,
            status: playerStatus,
            unanswered: isUnanswered,
            change: playerChange
        });
    }

    // Adds a set of LEDs that plays effects, whose reading is its LED state (ledstate.js):
    // on while an effect runs or any LED is lit, its change paused while lit with none
    // running. See www/CLAUDE.md, *Device status icons*, *Kinds*.
    // addLeds('ambient', 'Ambient Light', '1~120~c~0')
    //   -> { id: 'ambient', ..., status: true, unanswered: false, change: 'paused' }
    addLeds(id, name, value) {
        const state = ledStateFields(value);
        let ledsStatus = null;
        let ledsChange = null;
        if (state !== null) {
            ledsStatus = state.lit || state.running;
            if (state.lit && !state.running) {
                ledsChange = LEDS_CHANGE_PAUSED;
            }
        }
        const isUnanswered = ledsStatus === null && isNoAnswer(value);
        this.devices.push({
            id: id,
            name: name,
            value: value,
            status: ledsStatus,
            unanswered: isUnanswered,
            change: ledsChange
        });
    }

    // -> { devices: [{ id: 'floor-lamp', name: 'Floor Lamp', value: '1', status: true, unanswered: false }] }
    getData() {
        return {
            devices: this.devices
        };
    }
}

// A room status is shared by every page asking for it while it is read and for
// this long after, so several pages polling one room read its devices once.
const ROOM_STATUS_REUSE_MS = 2000;
// the room statuses held, by room route
const sharedRoomReads = heldReads(ROOM_STATUS_REUSE_MS);

// Reads a room's devices and the thermostat at once and answers the room's status
// with the thermostat's added as HVAC: { devices, HVAC }. The thermostat is never one
// of the room's devices.
async function roomStatusWithThermostat(readRoomStatus, readThermostat) {
    const [roomStatus, thermostat] = await Promise.all([
        readRoomStatus(),
        readThermostat()
    ]);
    roomStatus.HVAC = thermostat;
    return roomStatus;
}

// Answers the room's status read in flight or settled within ROOM_STATUS_REUSE_MS,
// or starts a new one. A failed read is not kept.
// sharedRoomStatus('bedrm', bedroomStatus, thermostatState)
function sharedRoomStatus(roomRoute, readRoomStatus, readThermostat) {
    return sharedRoomReads.read(roomRoute, () => {
        return roomStatusWithThermostat(readRoomStatus, readThermostat);
    });
}

// Drops every shared room status, so the next read sees what a command changed.
// Every command route but the status routes calls it.
function forgetRoomStatus() {
    sharedRoomReads.forget();
}

//// routes ////

// Starts a scene's sends together without waiting for them, and answers "OK". Once the
// sends have ended the shared statuses are dropped again: a status read while the scene
// was on its way may hold the devices as they were before it.
// startScene([sendLamp('wl1_led1on'), sendLamp('wl1_led2on')]) -> "OK"
function startScene(sends) {
    Promise.all(sends).catch(() => {}).then(() => forgetRoomStatus());
    return "OK";
}

// Adds GET /api/<room>/<device>/:command, answered by sendCommand(command, value), the
// value its ?value= or ''. The shared room statuses are dropped before the command and
// again once it has ended, as a status read meanwhile may hold the device as it was.
//   GET /api/livingrm/lamp/wl1_dual_set?value=120 -> sendLampCommand('wl1_dual_set', '120')
function registerDeviceRoute(app, room, device, sendCommand) {
    registerCommandRoute(app, `/api/${room}/${device}/:command`, async request => {
        forgetRoomStatus();
        const value = queryText(request, 'value');
        try {
            return await sendCommand(request.params.command, value);
        } finally {
            forgetRoomStatus();
        }
    });
}

module.exports = {
    PROCESS_TIMEOUT,
    DEVICE_ADDRESSES,
    callPico,
    callPicoText,
    sendPicoCode,
    callPiRoute,
    tableDevice,
    pingSwitchedDevice,
    RoomManager,
    sharedRoomStatus,
    forgetRoomStatus,
    startScene,
    registerDeviceRoute
};
