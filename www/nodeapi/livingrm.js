//// Automate API - Living Room ////
//
// The living room's devices, each on its own route (rooms.js, registerDeviceRoute):
//   GET /api/livingrm/stereo/<command>              the stereo, over the LEDwall's serial line
//   GET /api/livingrm/lamp/<command>[?value=]       the floor lamp (Pico W, lrmlamp1)
//   GET /api/livingrm/desktop/<command>             the desktop PC
//   GET /api/livingrm/thermostat/<command>[?value=] the SmartThermo (Pico W, lrthermo1)
//   GET /api/livingrm/ceiling/<command>             the ceiling light, which has no
//                                                   controller yet: every command is invalid
// controller.js adds the room's status (/api/livingrm/status) and scenes
// (/api/livingrm/scenes/<scene>) from LIVINGRM_ROOM. An unknown command answers
// "lrXmit: invalid command", and a refused "_set" value "lrXmit: non-numeric value" or
// "lrXmit: out-of-range value", which the page's thermostat window reads.

const {
    DEVICE_ADDRESSES, callPico, callPicoText,
    sendPicoCode, callPiRoute, tableDevice, pingSwitchedDevice, RoomManager, startScene,
    registerDeviceRoute
} = require('./rooms');
const { isNumeric, splitByDelimiter } = require('./utilities');
const { sendLedCommand } = require('./ledparser');

// this room's routes start /api/livingrm/
const ROOM_ROUTE = 'livingrm';
// the prefix of this room's command errors
const ERROR_PREFIX = 'lrXmit';
const INVALID_COMMAND = `${ERROR_PREFIX}: invalid command`;

//// stereo ////

// Stereo commands: command -> the code the LEDwall sends on its serial line
const STEREO_CODES = {
    hifistate:     "15019",
    hifistateoff:  "15018",
    hifistateon:   "15017",
    hifitoggle:    "15016",
    aux:           "15002",
    phono:         "15003",
    usb:           "15001",
    coax:          "15004",
    opt:           "15005",
    curinput:      "15007",
    autodac:       "15006",
    vlimit:        "15015",
    togglehpf:     "15014",
    curhpfvollim:  "15020",
    voldisplay:    "15013",
    volmute:       "15012",
    voldwn:        "15010",
    volup:         "15011",
    voldwnc:       "15008",
    volupc:        "15009",
    submute:       "17001",
    subup:         "17002",
    subdwn:        "17003",
    subup_fast:    "17004",
    subdwn_fast:   "17005"
};

// sendStereoCommand('hifistateon') -> the stereo's reply to its on code
const sendStereoCommand = tableDevice(STEREO_CODES, INVALID_COMMAND, code =>
    callPiRoute(DEVICE_ADDRESSES.lrxmit, 'serial/stereo', { code: code }));

//// floor lamp ////

// Floor lamp commands: command -> [Pico command, Pico value]. The lamp answers both
// of its channels, the lamp and the accent LED, as "lamp~accent".
const LAMP_PICO_CODES = {
    wl1_dual:     ["4", "0"],
    wl1_dualoff:  ["1", "2"],
    wl1_dualon:   ["1", "3"],
    wl1_led1off:  ["1", "2"],
    wl1_led1on:   ["1", "3"],
    wl1_led1:     ["1", "0"],
    wl1_led2off:  ["2", "0"],
    wl1_led2on:   ["2", "1"],
    wl1_led2:     ["2", "2"]
};
// sets the accent LED's level (Pico command 3), the value sent as the page gave it
const LAMP_LEVEL_SET = 'wl1_dual_set';
const LAMP_LEVEL_PICO_COMMAND = "3";

// the table's commands, each a fixed Pico command and value
const sendLampCode = tableDevice(LAMP_PICO_CODES, INVALID_COMMAND, ([picoCommand, picoValue]) =>
    callPico(DEVICE_ADDRESSES.lrmlamp1, picoCommand, picoValue));

// sendLampCommand('wl1_dual') -> "1~128"; sendLampCommand('wl1_dual_set', '120')
async function sendLampCommand(command, value = '') {
    if (command === LAMP_LEVEL_SET) {
        return await callPico(DEVICE_ADDRESSES.lrmlamp1, LAMP_LEVEL_PICO_COMMAND, value);
    }
    return await sendLampCode(command);
}

//// desktop PC ////

// presses the PC's power relay on the LEDwall
function pressDesktopPower() {
    return callPiRoute(DEVICE_ADDRESSES.lrxmit, 'pc-power/press');
}

// How long the desktop may take to start or wake, and to go down, in (ms)
const DESKTOP_WAKE_LIMIT = 120000;
const DESKTOP_SLEEP_LIMIT = 60000;

// The desktop's state is a ping, or "waking" / "sleeping" while it changes; its on and
// off press the PC's power relay on the LEDwall, only when the state would change and
// never twice for one change (rooms.js).
// sendDesktopCommand('wkststate') -> "1"
const sendDesktopCommand = pingSwitchedDevice({
    address: DEVICE_ADDRESSES.desk,
    stateCommand: 'wkststate',
    onCommand: 'wkststateon',
    offCommand: 'wkststateoff',
    turnOn: pressDesktopPower,
    turnOff: pressDesktopPower,
    wakeLimit: DESKTOP_WAKE_LIMIT,
    sleepLimit: DESKTOP_SLEEP_LIMIT,
    invalid: INVALID_COMMAND
});

//// thermostat ////

// Thermostat (SmartThermo, Pico W) commands, in the form sendPicoCode() takes:
// command -> [Pico command, Pico value, reader]. A null value is the page's ?value=.
// The log and the full status answer several lines, so callPicoText() reads them.
//
// The setpoint is "lr-thermo1_target", not "_setpoint", so its set command reads as
// the others do ("lr-thermo1_target_set").
const THERMOSTAT_PICO_CODES = {
    "lr-thermo1":               ["11", "0",  callPico],     // mode~fan~setpoint~temperature~humidity~sensor~W1~Y1~G~running
    "lr-thermo1_temp":          ["2",  "0",  callPico],     // °F, one decimal, or NA
    "lr-thermo1_humidity":      ["2",  "1",  callPico],     // %, one decimal, or NA
    "lr-thermo1_sensor":        ["2",  "2",  callPico],     // 0 ok, 1 starting, 2 startup lockout, 3 stale, 4 failed
    "lr-thermo1_relays":        ["2",  "3",  callPico],     // W1~Y1~G, 1 closed
    "lr-thermo1_running":       ["2",  "4",  callPico],     // 0 idle, 1 heating, 2 cooling, 3 fan only
    "lr-thermo1_config":        ["8",  "0",  callPico],     // mode~fan~setpoint
    "lr-thermo1_target":        ["8",  "3",  callPico],
    "lr-thermo1_target_set":    ["3",  null, callPico],     // 50-80 °F
    "lr-thermo1_mode":          ["8",  "4",  callPico],
    "lr-thermo1_mode_set":      ["4",  null, callPico],     // 0 off, 1 heat, 2 cool
    "lr-thermo1_fan":           ["8",  "5",  callPico],
    "lr-thermo1_fan_set":       ["5",  null, callPico],     // 0 auto, 1 on
    "lr-thermo1_color":         ["8",  "7",  callPico],
    "lr-thermo1_color_set":     ["7",  null, callPico],     // 0-14, the display's text colour
    "lr-thermo1_backlight":     ["8",  "6",  callPico],
    "lr-thermo1_backlight_set": ["6",  null, callPico],     // 0-255, the display's resting level
    "lr-thermo1_reset":         ["12", "1",  callPico],     // off, fan auto, 70 °F, white text
    "lr-thermo1_log":           ["9",  "0",  callPicoText],
    "lr-thermo1_log_set":       ["9",  null, callPicoText], // newest 1-60 lines
    "lr-thermo1_status":        ["10", "0",  callPicoText]
};

// sendThermostatCommand('lr-thermo1_target_set', '71') -> "71"
const sendThermostatCommand = tableDevice(THERMOSTAT_PICO_CODES, INVALID_COMMAND,
    (codes, value) => sendPicoCode(codes, DEVICE_ADDRESSES.lrthermo1, value, ERROR_PREFIX));

// The thermostat's one-line status has this many fields, the sensor state the
// sixth and what the HVAC is doing the last:
// mode~fan~setpoint~temperature~humidity~sensor~W1~Y1~G~running
const THERMO_STATUS_FIELDS = 10;
const THERMO_SENSOR_FIELD = 5;

// Reads the thermostat and answers its raw codes for every room status, for the
// page to decode: running (0 idle, 1 heating, 2 cooling, 3 fan only) and sensor
// (0 ok, 1 starting, 2 startup lockout, 3 stale, 4 failed). An answer that is not a
// status (the Pico offline or refusing) leaves both null and is passed on as reply.
// "1~0~70~69.4~41.0~0~1~0~0~1" -> { running: 1, sensor: 0, reply: null }
// "commonAPIRequest exception: …" -> { running: null, sensor: null, reply: "commonAPIRequest exception: …" }
async function thermostatState() {
    const reading = String(await sendThermostatCommand("lr-thermo1"));
    const fields = reading.split('~');
    const runningField = fields[fields.length - 1];
    const sensorField = fields[THERMO_SENSOR_FIELD];
    const hasAllFields = fields.length === THERMO_STATUS_FIELDS;
    const isStatus = hasAllFields && isNumeric(runningField) && isNumeric(sensorField);
    if (isStatus) {
        return { running: Number(runningField), sensor: Number(sensorField), reply: null };
    }
    return { running: null, sensor: null, reply: reading };
}

//// status and scenes ////

// Reads every living room device at once and answers { devices }, each device under
// the id its button on the page names (html/livingrm.js).
async function livingRoomStatus() {
    const [lamp, desktop, stereo] = await Promise.all([
        sendLampCommand("wl1_dual"),
        sendDesktopCommand("wkststate"),
        sendStereoCommand("hifistate")
    ]);
    const room = new RoomManager();
    // the lamp answers both of its channels as "lamp~accent"
    const [floorLamp, floorAccent] = splitByDelimiter(lamp, '~');
    room.addDevice('floor-lamp', 'Floor Lamp', floorLamp);
    room.addDevice('floor-accent', 'Floor Accent', floorAccent);
    room.addDevice('desktop', 'Desktop PC', desktop);
    room.addDevice('stereo', 'Stereo System', stereo);
    return room.getData();
}

// The room's scenes, each started without waiting, answering "OK"
const LIVINGRM_SCENES = {
    'on': () => startScene([
        sendLampCommand("wl1_led1on"),
        sendLampCommand("wl1_led2on"),
        sendDesktopCommand("wkststateon"),
        sendStereoCommand("hifistateon"),
        sendLedCommand("play/abstract")
    ]),
    'off': () => startScene([
        sendLampCommand("wl1_led1off"),
        sendLampCommand("wl1_led2off"),
        sendDesktopCommand("wkststateoff"),
        sendStereoCommand("hifistateoff"),
        sendLedCommand("stop")
    ]),
    'lights-on': () => startScene([
        sendLampCommand("wl1_led1on"),
        sendLampCommand("wl1_led2on")
    ]),
    'lights-off': () => startScene([
        sendLampCommand("wl1_led1off"),
        sendLampCommand("wl1_led2off"),
        sendLedCommand("stop")
    ])
};

//// ceiling light ////

// The ceiling light's page button (clr1) has no controller behind it yet, so every
// command answers as invalid, which its menu draws as an error row:
// sendCeilingCommand('clr1') -> "lrXmit: invalid command"
async function sendCeilingCommand() {
    return INVALID_COMMAND;
}

// What controller.js needs of the room: its route, status and scenes
const LIVINGRM_ROOM = {
    route: ROOM_ROUTE,
    readStatus: livingRoomStatus,
    scenes: LIVINGRM_SCENES
};

// Adds the living room's device routes to the app (listed at the top of the file).
function registerLivingrmRoutes(app) {
    registerDeviceRoute(app, ROOM_ROUTE, 'stereo', sendStereoCommand);
    registerDeviceRoute(app, ROOM_ROUTE, 'lamp', sendLampCommand);
    registerDeviceRoute(app, ROOM_ROUTE, 'desktop', sendDesktopCommand);
    registerDeviceRoute(app, ROOM_ROUTE, 'thermostat', sendThermostatCommand);
    registerDeviceRoute(app, ROOM_ROUTE, 'ceiling', sendCeilingCommand);
}

module.exports = { LIVINGRM_ROOM, registerLivingrmRoutes, thermostatState };
