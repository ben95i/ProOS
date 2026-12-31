/////////////////////////////////////////////////
////// Automate Home Automation Server API //////
///////////// by Ben Provenzano III /////////////
/////////////////////////////////////////////////
//
// The server's command routes, every one a GET answered as JSON: the rooms' status
// and scenes, every room's device routes, weather, site lookup and the clock, with
// the page's file routes, /api/read and /api/write. A Pi installs rpi/controller.js
// over this file, with the same two exports. See www/CLAUDE.md, *Routes*.

const path = require('path');
const express = require('express');
const { readFileSync, writeFile } = require('fs');
const { query } = require('express-validator');
const { registerCommandRoute, queryText, UnknownCommandError,
    API_TEXT_PATTERN, badRequest, hasCommand } = require('./utilities');
const { sharedRoomStatus, forgetRoomStatus } = require('./rooms');
const { LIVINGRM_ROOM, registerLivingrmRoutes, thermostatState } = require('./livingrm');
const { BEDRM_ROOM, registerBedrmRoutes } = require('./bedrm');
const { BATHRM_ROOM, registerBathrmRoutes } = require('./bathrm');
const { runSiteLookup } = require('./sitelookup');
const { runWeatherWidget } = require('./weather');
const { registerClockRoutes } = require('./clock');
const { triggerCommand, STORE_DIR, LOCKS_DIR } = require('./ramdisk');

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

// The most of a file /api/write takes, in bytes, and the most of one /api/read answers, its
// end, in characters. The two are one size, so a file the page saved (the bookmarks, the
// lists) always comes back whole; only a longer command output is cut to its end.
const maxWriteSize = 5 * 1024 * 1024;
const maxReadSize = maxWriteSize;
// files the page writes but /api/read never answers: the passphrases the host's jobs
// read (the backup drives' key, the Archive's gocryptfs passfile)
const UNREADABLE_FILES = ['bkppwd', 'fusearch'];

// The page reads and writes only the RAM disk's store/ (saved state and command output,
// the default) and, in locks/, its own edit locks, never a host script's lock.
const STORE_FOLDER = 'store';
const LOCKS_FOLDER = 'locks';
const PAGE_LOCK_FILES = ['bookmarks', 'lists'];

// A file the page may reach, or null when it may not:
// pagePath('lists') -> /var/www/html/ram/store/lists.txt
// pagePath('lists', 'locks') -> /var/www/html/ram/locks/lists.txt
// pagePath('bkpjob', 'locks') -> null
const pagePath = (filename, folder = STORE_FOLDER) => {
    if (filename.includes('..')) throw new Error('directory traversal attempt blocked');
    let folderPath = null;
    if (folder === STORE_FOLDER) {
        folderPath = STORE_DIR;
    } else if (folder === LOCKS_FOLDER && PAGE_LOCK_FILES.includes(filename)) {
        folderPath = LOCKS_DIR;
    }
    if (folderPath === null) {
        return null;
    }
    return path.join(folderPath, `${filename}.txt`);
};

/**
 * Adds the page's file routes, GET /api/read and POST /api/write, which reach the RAM
 * disk's store/ and the page's own edit locks alone. See www/CLAUDE.md, *Routes*.
 */
function registerFileRoutes(app) {
    app.get('/api/read', [
        query('file').notEmpty().matches(API_TEXT_PATTERN),
        query('folder').optional().matches(API_TEXT_PATTERN)
    ], (req, res) => {
        try {
            if (badRequest(req, res)) return;
            const fileArg = req.query.file;
            const filePath = pagePath(fileArg, req.query.folder);
            // anything the page may reach but a passphrase
            const isPassphrase = UNREADABLE_FILES.includes(fileArg);
            if (filePath === null || isPassphrase) {
                return res.status(404).json(`no readable file ${fileArg}`);
            }
            const file = readFileSync(filePath, 'utf8');
            res.status(200).json(file.slice(-maxReadSize));
        } catch (err) {
            res.status(500).json(`internal server error: ${err.message}`);
        }
    });

    app.post('/api/write', express.text({ type: '*/*', limit: maxWriteSize }), [
        query('file').notEmpty().matches(API_TEXT_PATTERN),
        query('folder').optional().matches(API_TEXT_PATTERN)
    ], (req, res) => {
        try {
            if (badRequest(req, res)) return;
            const filePath = pagePath(req.query.file, req.query.folder);
            if (filePath === null) {
                return res.status(404).json(`no writable file ${req.query.file}`);
            }
            let body = req.body;
            if (typeof body !== 'string') {
                body = JSON.stringify(req.body);
            }
            writeFile(filePath, body || '', (err) => {
                if (err) return res.status(500).json(`write failed: ${err.message}`);
                res.status(200).end();
            });
        } catch (err) {
            res.status(500).json(`internal server error: ${err.message}`);
        }
    });
}

/**
 * Adds every server command route to the app. Every route but a room's status drops
 * the shared room statuses first, as the command may change what they read.
 */
function registerCommandRoutes(app) {
    registerFileRoutes(app);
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
    registerClockRoutes(app);
}

/**
 * Starts a host command for /api/svrcmd (svrcmd.js) by dropping its trigger file,
 * ram/<command>.txt, for the host's file-monitor, and answers "OK". The Wi-Fi join
 * runs on a Pi only, and commandArg is not used on the server.
 * runServerCommand('mnt_arch_region', '') -> "OK"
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
