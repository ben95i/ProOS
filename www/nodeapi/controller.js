/////////////////////////////////////////////////
////// Automate Home Automation Server API //////
///////////// by Ben Provenzano III /////////////
/////////////////////////////////////////////////
//
// The server's command routes, every one a GET answered as JSON (apiroutes.js):
//   /api/<room>/status                 a room's devices, each under the id its button
//                                      on the page names, and the thermostat:
//                                      { devices: [{ id, name, value, status }], HVAC }
//   /api/<room>/scenes/<scene>         on, off, lights-on, lights-off; answers "OK"
//   /api/scenes/all-on · all-off       every room's on or off scene; answers "OK"
//   /api/<room>/<device>/<command>     a device command (livingrm.js, bedrm.js, bathrm.js)
//   /api/weather                       the weather widget's reading (weather.js)
//   /api/sitelookup?url=<base64>       a page's title and favicon (sitelookup.js)
// <room> is livingrm, bedrm or bathrm, as the room's module is named. The LED routes
// are ledparser.js's. runServerCommand() starts a host command for /api/svrcmd.
// A Pi installs rpi/controller.js over this file, with the same two exports.

const { registerCommandRoute, queryText, UnknownCommandError } = require('./apiroutes');
const { sharedRoomStatus, forgetRoomStatus, hasCommand } = require('./rooms');
const { LIVINGRM_ROOM, registerLivingrmRoutes, thermostatState } = require('./livingrm');
const { BEDRM_ROOM, registerBedrmRoutes } = require('./bedrm');
const { BATHRM_ROOM, registerBathrmRoutes } = require('./bathrm');
const { runSiteLookup } = require('./sitelookup');
const { runWeatherWidget } = require('./weather');
const { triggerCommand } = require('./ramdisk');

// the command only a Pi runs (rpi/controller.js), refused here
const WIFI_JOIN_COMMAND = 'wifijoin';

// The rooms, in the order the all-rooms scenes reach them
const ROOMS = [BEDRM_ROOM, BATHRM_ROOM, LIVINGRM_ROOM];

// The scenes for every room at once: scene -> each room's scene it starts
const ALL_ROOM_SCENES = {
    'all-on': 'on',
    'all-off': 'off'
};

// Starts one scene in every room and answers "OK": startAllRoomsScene('off')
function startAllRoomsScene(roomScene) {
    ROOMS.forEach(room => room.scenes[roomScene]());
    return "OK";
}

// Starts a room's scene, or throws UnknownCommandError for a scene it does not have:
// startRoomScene(BEDRM_ROOM, 'lights-on') -> "OK"
function startRoomScene(room, scene) {
    if (!hasCommand(room.scenes, scene)) {
        throw new UnknownCommandError(`no ${room.route} scene named ${scene}`);
    }
    return room.scenes[scene]();
}

// Adds /api/<room>/status and /api/<room>/scenes/:scene for one room.
function registerRoomRoutes(app, room) {
    registerCommandRoute(app, `/api/${room.route}/status`, () => {
        return sharedRoomStatus(room.route, room.readStatus, thermostatState);
    });
    registerCommandRoute(app, `/api/${room.route}/scenes/:scene`, request => {
        forgetRoomStatus();
        return startRoomScene(room, request.params.scene);
    });
}

// Reads the weather widget's reading, or answers the failure as text.
async function readWeather() {
    try {
        return await runWeatherWidget();
    } catch (error) {
        return `weatherWidget error: ${error.message}`;
    }
}

/**
 * Adds every server command route to the app (listed at the top of the file).
 * Every route but a room's status drops the shared room statuses first, as the
 * command may change what they read.
 * @param {object} app - the express app
 */
function registerCommandRoutes(app) {
    ROOMS.forEach(room => registerRoomRoutes(app, room));
    registerLivingrmRoutes(app);
    registerBedrmRoutes(app);
    registerBathrmRoutes(app);
    registerCommandRoute(app, '/api/scenes/:scene', request => {
        forgetRoomStatus();
        const scene = request.params.scene;
        if (!hasCommand(ALL_ROOM_SCENES, scene)) {
            throw new UnknownCommandError(`no scene named ${scene}`);
        }
        return startAllRoomsScene(ALL_ROOM_SCENES[scene]);
    });
    registerCommandRoute(app, '/api/weather', () => {
        forgetRoomStatus();
        return readWeather();
    });
    registerCommandRoute(app, '/api/sitelookup', request => {
        forgetRoomStatus();
        return runSiteLookup(queryText(request, 'url'));
    });
}

/**
 * Starts a host command for /api/svrcmd (svrcmd.js): drops a trigger file,
 * ram/<command>.txt, for the host's file-monitor to pick up, and answers "OK". The
 * command's output goes to the file its outputRoutes row names in store/
 * (ram/store/regions.txt). The Wi-Fi join runs on a Pi only.
 *
 * runServerCommand('mnt_arch_region', '') -> "OK"
 * runServerCommand('', '')                -> "empty server command!"
 *
 * @param {string} command - the command, as its trigger file is named
 * @param {string} commandArg - not used on the server
 * @returns {Promise<string>}
 */
async function runServerCommand(command, commandArg = '') {
    if (!command) {
        return "empty server command!";
    }
    if (command === WIFI_JOIN_COMMAND) {
        return "server command exception: wifijoin runs on a Pi only";
    }
    await triggerCommand(command);
    return "OK";
}

module.exports = { registerCommandRoutes, runServerCommand };
