//// Automate API - Shared Room Code ////
//
// What the room modules (livingrm.js, bedrm.js, bathrm.js) share: the device
// addresses, the calls to Pico controllers and to other Automate devices, the room
// status, and the routes a room's devices are reached on. Imports go downwards only:
// controller.js -> livingrm.js, bedrm.js, bathrm.js -> rooms.js.

const { registerCommandRoute, queryText } = require('./apiroutes');
const { localPing } = require('./ping');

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

//// helpers ////

// True for text that is a whole number: isNumeric('0128') -> true, isNumeric('1.5') -> false
function isNumeric(value) {
    if (typeof value !== 'string') {
        return false;
    }
    if (value.trim() === '') {
        return false;
    }
    const number = Number(value);
    return Number.isInteger(number);
}

// Splits text at its first delimiter only: splitByDelimiter('a-b-c') -> ['a', 'b-c']
function splitByDelimiter(text, delimiter = '-') {
    if (!text) {
        return ['', ''];
    }
    const parts = text.split(delimiter);
    const before = parts[0] || '';
    let after = '';
    if (parts.length > 1) {
        after = parts.slice(1).join(delimiter);
    }
    return [before, after];
}

// A level as the three digits a transmitter expects: padOctet(7) -> "007"
function padOctet(value) {
    return String(value).padStart(3, "0");
}

// Everything a failed child process can tell, on one line:
// processProgramError(error) -> "Command failed with code 1 ,signal: NONE : Message: …"
function processProgramError(error, separator = ' : ') {
    if (!error) {
        return 'Unknown error occurred';
    }
    if (typeof error === 'string') {
        return error;
    }
    let stderr = '';
    if (typeof error.stderr === 'string') {
        stderr = error.stderr.trim();
    }
    let stdout = '';
    if (typeof error.stdout === 'string') {
        stdout = error.stdout.trim();
    }
    const code = error.code || 'UNKNOWN';
    const signal = error.signal || 'NONE';
    const baseMessage = (error.message || '').trim();
    const lines = [`Command failed with code ${code} ,signal: ${signal}`];
    if (baseMessage) {
        lines.push(`Message: ${baseMessage}`);
    }
    if (stderr) {
        lines.push(`stderr: ${stderr}`);
    }
    if (stdout) {
        lines.push(`stdout: ${stdout}`);
    }
    return lines.join(separator);
}

// True when table has its own entry for command (never one from Object's prototype):
// hasCommand({ volup: '15011' }, 'volup') -> true
function hasCommand(table, command) {
    return Object.prototype.hasOwnProperty.call(table, command);
}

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

// Asks a device's URL and answers its text, or the failure as text:
// commonAPIRequest('http://192.168.1.18:4000/api?4,,0~') -> "1~128"
async function commonAPIRequest(address, delimiter = '') {
    try {
        const response = await fetch(address, { signal: AbortSignal.timeout(PROCESS_TIMEOUT) });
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

// Sends one command from a Pico code table (command -> [Pico command, Pico value,
// reader]) to the Pico at target. A null value is the website's (the "_set"
// commands): it is sent as the Pico reads it, a whole number of up to 4 digits
// ("0128" -> "128"), and refused here when it is not one, so an empty value never
// reaches the Pico as 0. Ranges within that are checked by the Pico itself. caller
// names the room in an error.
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

// A device driven by a code table: the send function it answers takes the page's
// command and its ?value=, looks the command up in the table, and hands its entry
// (a code, a route, an array) and the value to act; an unknown command answers
// invalid. tableDevice(STEREO_CODES, INVALID_COMMAND, code => callPiRoute(…, { code }))
// -> async (command, value) => the device's reply
function tableDevice(table, invalid, act) {
    return async function sendCommand(command, value = '') {
        if (!hasCommand(table, command)) {
            return invalid;
        }
        return await act(table[command], value);
    };
}

// A PC-style device driven by a ping and two actions: its state command answers the
// ping ("1" online), and its on and off commands act (turnOn, turnOff) only when the
// ping says the state would change, answering "<address> is already online" or
// "… offline" otherwise. Any other command answers invalid.
// pingSwitchedDevice({ address, stateCommand: 'brpc', onCommand: 'brpcon',
//   offCommand: 'brpcoff', turnOn, turnOff, invalid: INVALID_COMMAND })
// -> async (command) => the reply
function pingSwitchedDevice(device) {
    return async function sendCommand(command) {
        switch (command) {
            case device.stateCommand:
                return await localPing(device.address);
            case device.offCommand:
                if (await localPing(device.address) === "1") {
                    return await device.turnOff();
                }
                return `${device.address} is already offline`;
            case device.onCommand:
                if (await localPing(device.address) === "1") {
                    return `${device.address} is already online`;
                }
                return await device.turnOn();
            default:
                return device.invalid;
        }
    };
}

// Asks another Automate device (a Pi or the bedroom PC) for one of its routes and
// answers its reply, by default what sits between its first and last "|" (the
// serial replies), or with delimiter '' the whole reply:
// callPiRoute(DEVICE_ADDRESSES.brpi, 'serial/hub', { code: '10007' }) -> "900"
// callPiRoute(DEVICE_ADDRESSES.brpi, 'relax/menu', null, '') -> the menu's rows
async function callPiRoute(target, route, queryValues = null, delimiter = '|') {
    let address = `http://${target}:${AUTOMATE_DEVICE_PORT}/api/${route}`;
    if (queryValues !== null) {
        const queryString = new URLSearchParams(queryValues).toString();
        address = `${address}?${queryString}`;
    }
    return await commonAPIRequest(address, delimiter);
}

//// room status ////

// Collects the devices of one room and works out whether the room counts as on:
// it does when any device in it is. A device whose reading is 0 is off, a whole
// number on, and anything else (an error) unknown.
class RoomManager {
    constructor() {
        this.roomState = null;
        this.devices = [];
    }

    // addDevice('Floor Lamp', '1')
    addDevice(name, value) {
        let deviceStatus = null;
        if (value === 0 || value === '0') {
            deviceStatus = false;
        } else if (isNumeric(value)) {
            deviceStatus = true;
        }
        this.devices.push({
            name: name,
            value: value,
            status: deviceStatus
        });
    }

    updateRoomState() {
        this.roomState = this.devices.some(device => device.status === true);
    }

    // -> { roomState: true, devices: [{ name, value, status }] }
    getData() {
        return {
            roomState: this.roomState,
            devices: this.devices
        };
    }
}

// A room status is shared by every page asking for it while it is read and for
// this long after, so several pages polling one room read its devices once.
const ROOM_STATUS_REUSE_MS = 2000;
// room route -> { reading: its promise, settledAt: epoch ms, or null in flight }
const sharedRoomReads = new Map();

// Reads a room's devices and the thermostat at once and answers the room's status
// with the thermostat's added as HVAC: { roomState, devices, HVAC }. The thermostat
// does not count towards roomState.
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
    const heldRead = sharedRoomReads.get(roomRoute);
    if (heldRead) {
        if (heldRead.settledAt === null) {
            return heldRead.reading;
        }
        const heldAgeMs = Date.now() - heldRead.settledAt;
        if (heldAgeMs < ROOM_STATUS_REUSE_MS) {
            return heldRead.reading;
        }
    }
    const newRead = {
        reading: roomStatusWithThermostat(readRoomStatus, readThermostat),
        settledAt: null
    };
    sharedRoomReads.set(roomRoute, newRead);
    newRead.reading.then(() => {
        newRead.settledAt = Date.now();
    }, () => {
        if (sharedRoomReads.get(roomRoute) === newRead) {
            sharedRoomReads.delete(roomRoute);
        }
    });
    return newRead.reading;
}

// Drops every shared room status, so the next read sees what a command changed.
// Every command route but the status routes calls it.
function forgetRoomStatus() {
    sharedRoomReads.clear();
}

//// routes ////

// Starts a scene's sends together without waiting for them, and answers "OK":
// startScene([sendLamp('wl1_led1on'), sendLamp('wl1_led2on')]) -> "OK"
function startScene(sends) {
    Promise.all(sends).catch(() => {});
    return "OK";
}

// Adds GET /api/<room>/<device>/:command, answered by sendCommand(command, value),
// value being the request's ?value= ('' without one). A device command may change
// what a room status reads, so the shared statuses are dropped first.
// registerDeviceRoute(app, 'livingrm', 'lamp', sendLampCommand)
//   GET /api/livingrm/lamp/wl1_dual_set?value=120 -> sendLampCommand('wl1_dual_set', '120')
function registerDeviceRoute(app, room, device, sendCommand) {
    registerCommandRoute(app, `/api/${room}/${device}/:command`, request => {
        forgetRoomStatus();
        const value = queryText(request, 'value');
        return sendCommand(request.params.command, value);
    });
}

module.exports = {
    PROCESS_TIMEOUT,
    DEVICE_ADDRESSES,
    isNumeric,
    splitByDelimiter,
    padOctet,
    processProgramError,
    hasCommand,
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
