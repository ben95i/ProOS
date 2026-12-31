//// Automate API - Bathroom ////
//
// The bathroom light (Pico W, bthrlight1) on its own route (rooms.js, registerDeviceRoute):
//   GET /api/bathrm/light/<command>[?value=]
// controller.js adds the room's status (/api/bathrm/status) and scenes
// (/api/bathrm/scenes/<scene>) from BATHRM_ROOM. An unknown command answers
// "bthrXmit: invalid command", and a refused "_set" value "bthrXmit: non-numeric value"
// or "bthrXmit: out-of-range value", which the page's settings window reads.

const {
    DEVICE_ADDRESSES, callPico, callPicoText,
    sendPicoCode, tableDevice, RoomManager, startScene, registerDeviceRoute
} = require('./rooms');
const { isNumeric, splitByDelimiter, hasCommand } = require('./utilities');

// this room's routes start /api/bathrm/
const ROOM_ROUTE = 'bathrm';
// the prefix of this room's command errors
const ERROR_PREFIX = 'bthrXmit';

// Bathroom light (Pico W) commands: command -> [Pico command, Pico value, reader].
// A null value is the page's ?value= (the "_set" commands), and the log and status
// answer several lines, so callPicoText() reads them.
//
// The Pico drives two LEDs, each with its own light mode (0 keep off, 1 automatic,
// 2 stay on) and trigger distance (cm):
//   accent: LED0, dimmable. "bthr-light1_accent" is its brightness, 1-255: the
//           level it is at, or is fading to, while it is on, and the level it will
//           come on at while it is off.
//   main:   LED1, on / off only.
// The accent's "_fade" is its fade time, 1-5 (about 1, 2, 3, 5 and 15 s from off to
// full); setting it makes the light fade to the opposite state and back to show it.
// An LED's "_state" is 1 or 0, and reports where a fade is heading from the moment
// it starts. "bthr-light1on" / "off" and "_states" (accent~main) act on both.
// "bthr-light1_delay" is the off delay (s), one for both LEDs: how long nobody must
// be detected before an automatic light turns off.
// "bthr-light1_config" reads the settings the two share a reply for:
//   accent distance~accent mode~main distance~main mode~accent fade~off delay
//
// Day and night: each LED's "_range" is its day trigger distance, and its
// "_night_range" the one used during the night while day and night mode
// ("bthr-light1_daynight", 0 off, 1 on) is on and the light's clock is set. The
// night runs from "_night_start" up to "_night_end", each a clock value, hours x
// 100 + minutes with no leading zeros: 2230 is 22:30, 700 is 07:00, 0 midnight.
// "bthr-light1_daynight_config" reads them all:
//   mode~night start~night end~accent night distance~main night distance~night in effect
const LIGHT_PICO_CODES = {
    "bthr-light1on":                 ["18", "1",  callPico],     // accent~main states after
    "bthr-light1off":                ["18", "0",  callPico],
    "bthr-light1_states":            ["18", "2",  callPico],     // accent~main, 1 on
    "bthr-light1_accent":            ["2",  "2",  callPico],
    "bthr-light1_accenton":          ["2",  "1",  callPico],     // the level the fade ends at
    "bthr-light1_accentoff":         ["2",  "0",  callPico],
    "bthr-light1_accent_state":      ["2",  "4",  callPico],
    "bthr-light1_accent_set":        ["3",  null, callPico],     // 0-255
    "bthr-light1_accent_mode":       ["8",  "13", callPico],
    "bthr-light1_accent_mode_set":   ["13", null, callPico],
    "bthr-light1_accent_range":      ["8",  "5",  callPico],
    "bthr-light1_accent_range_set":  ["5",  null, callPico],     // 1-490 cm
    "bthr-light1_accent_night_range":     ["8",  "21", callPico],
    "bthr-light1_accent_night_range_set": ["21", null, callPico], // 1-490 cm
    "bthr-light1_accent_fade":       ["8",  "19", callPico],
    "bthr-light1_accent_fade_set":   ["19", null, callPico],     // 1-5, then shows the fade
    "bthr-light1_main_state":        ["14", "2",  callPico],
    "bthr-light1_mainon":            ["14", "1",  callPico],     // the state after
    "bthr-light1_mainoff":           ["14", "0",  callPico],
    "bthr-light1_main_mode":         ["8",  "17", callPico],
    "bthr-light1_main_mode_set":     ["17", null, callPico],
    "bthr-light1_main_range":        ["8",  "15", callPico],
    "bthr-light1_main_range_set":    ["15", null, callPico],     // 1-490 cm
    "bthr-light1_main_night_range":       ["8",  "22", callPico],
    "bthr-light1_main_night_range_set":   ["22", null, callPico], // 1-490 cm
    "bthr-light1_delay":             ["8",  "7",  callPico],     // both lights' off delay
    "bthr-light1_delay_set":         ["7",  null, callPico],     // 1-9999 s
    "bthr-light1_daynight":          ["8",  "25", callPico],     // 0 off, 1 on
    "bthr-light1_daynight_set":      ["25", null, callPico],
    "bthr-light1_daynight_config":   ["8",  "1",  callPico],     // every day and night setting
    "bthr-light1_night_start":       ["8",  "23", callPico],
    "bthr-light1_night_start_set":   ["23", null, callPico],     // a clock value, 0-2359
    "bthr-light1_night_end":         ["8",  "24", callPico],
    "bthr-light1_night_end_set":     ["24", null, callPico],     // a clock value, 0-2359
    "bthr-light1_motion":            ["2",  "3",  callPico],     // 0 nobody, 1 still, 2 moving
    "bthr-light1_config":            ["8",  "0",  callPico],     // the six fields above
    "bthr-light1_reset":             ["12", "1",  callPico],
    "bthr-light1_log":               ["9",  "0",  callPicoText],
    "bthr-light1_log_set":           ["9",  null, callPicoText], // newest 1-60 lines
    "bthr-light1_status":            ["10", "0",  callPicoText],
    "bthr-light1_sensor":            ["10", "1",  callPicoText],
    "bthr-light1_time":              ["20", "0",  callPico],     // set~epoch~UTC offset, "0~0~0" not set
    "bthr-light1_time_sync":         ["20", "1",  callPico]      // asks the server now: 1 started, 0 not
};

// Commands that read several of the table's values in turn and answer them joined
// by "~", so a menu that needs them all opens on one request. The Pico serves one
// request at a time, so each read waits for the one before it.
const LIGHT_MENU_READS = {
    // level~mode~state, for the Accent menu
    "bthr-light1_accent_menu": ["bthr-light1_accent", "bthr-light1_accent_mode", "bthr-light1_accent_state"],
    // mode~state, for the Ambient menu
    "bthr-light1_main_menu":   ["bthr-light1_main_mode", "bthr-light1_main_state"]
};

// Reads table commands one after the other: "128~1~0", or the first reply that is
// not a number (an error) as it came.
async function readLightInTurn(commands) {
    const replies = [];
    for (const command of commands) {
        const reply = await sendLightCommand(command);
        if (!isNumeric(reply)) {
            return reply;
        }
        replies.push(reply);
    }
    return replies.join('~');
}

// the table's commands, each one Pico call (rooms.js tableDevice)
const sendLightCode = tableDevice(LIGHT_PICO_CODES, `${ERROR_PREFIX}: invalid command`,
    (codes, value) => sendPicoCode(codes, DEVICE_ADDRESSES.bthrlight1, value, ERROR_PREFIX));

// sendLightCommand('bthr-light1_mainon') -> turns the main light on;
// sendLightCommand('bthr-light1_accent_set', '128'). A "_set" value is checked by
// sendPicoCode().
async function sendLightCommand(command, value = '') {
    if (hasCommand(LIGHT_MENU_READS, command)) {
        return await readLightInTurn(LIGHT_MENU_READS[command]);
    }
    return await sendLightCode(command, value);
}

// Reads both lights and answers { devices }, each light under the id its button on the
// page names (html/bathrm.js). A light is on whether motion or the website switched it
// on. Both are read in one request as their on / off states ("accent~main"), not the
// accent's brightness, which stays above 0 while it is off (it holds the level it will
// come on at). A reply that is not two states (the light offline) goes on both devices
// as it came.
async function bathroomStatus() {
    const room = new RoomManager();
    const reply = await sendLightCommand("bthr-light1_states");
    let [accent, main] = splitByDelimiter(reply, '~');
    const bothStates = isNumeric(accent) && isNumeric(main);
    if (!bothStates) {
        accent = reply;
        main = reply;
    }
    room.addDevice('ambient', 'Ambient Light', main);
    room.addDevice('accent', 'Accent Lights', accent);
    return room.getData();
}

// the light mode on puts both lights in: 2, Stay On
const STAY_ON_MODE = '2';

// Both lights to Stay On, without waiting: "OK"
function bathroomOn() {
    return startScene([
        sendLightCommand("bthr-light1_accent_mode_set", STAY_ON_MODE),
        sendLightCommand("bthr-light1_main_mode_set", STAY_ON_MODE)
    ]);
}

// Both lights off by their modes, without waiting: "OK"
function bathroomOff() {
    return startScene([
        sendLightCommand("bthr-light1off")
    ]);
}

// The room's scenes; its lights are its only devices, so lights-on and lights-off
// are on and off.
const BATHRM_SCENES = {
    'on': bathroomOn,
    'off': bathroomOff,
    'lights-on': bathroomOn,
    'lights-off': bathroomOff
};

// What controller.js needs of the room: its route, status and scenes
const BATHRM_ROOM = {
    route: ROOM_ROUTE,
    readStatus: bathroomStatus,
    scenes: BATHRM_SCENES
};

// Adds the bathroom's device route to the app (listed at the top of the file).
function registerBathrmRoutes(app) {
    registerDeviceRoute(app, ROOM_ROUTE, 'light', sendLightCommand);
}

module.exports = { BATHRM_ROOM, registerBathrmRoutes };
