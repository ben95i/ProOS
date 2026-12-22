//// Automate REST API - the host's RAM disk ////
//
// What the routes that work through the Proxmox host's scripts share: the RAM disk they
// trade files in, the trigger file that starts a host command, and the wait for a status
// file the host rewrites. The host's file-monitor claims each ram/<command>.txt and runs
// the command (pve/config/file-monitor.sh, apicmds.sh), which writes its files back into
// the same RAM disk's store/. Used by backup.js, vms.js, disks.js, ups.js and pvestatus.js:
//   const { RAM_DIR, readTextOrNull, triggerCommand } = require('./ramdisk');

const fsPromises = require('fs/promises');
const path = require('path');

// the host's RAM disk, bind-mounted into the automate LXC. It holds only the trigger
// files; everything else is in a folder of its own, which file-monitor does not watch:
// the data files (saved state, every command's output, the status and log files) in
// store/, and the host scripts' lock files in locks/
const RAM_DIR = '/var/www/html/ram';
const STORE_DIR = path.join(RAM_DIR, 'store');
const LOCKS_DIR = path.join(RAM_DIR, 'locks');

// A file's text, or null when it does not exist.
async function readTextOrNull(filePath) {
    try {
        return await fsPromises.readFile(filePath, 'utf8');
    } catch (error) {
        if (error.code === 'ENOENT') {
            return null;
        }
        throw error;
    }
}

// Drops the empty trigger file the host's file-monitor runs: triggerCommand('vm_status')
// -> ram/vm_status.txt
async function triggerCommand(command) {
    await fsPromises.writeFile(path.join(RAM_DIR, `${command}.txt`), '');
}

// a status field as a number, or null when empty: '3600' -> 3600
function numberOrNull(field) {
    if (field === undefined || field === '') {
        return null;
    }
    const fieldNumber = Number(field);
    if (Number.isNaN(fieldNumber)) {
        return null;
    }
    return fieldNumber;
}

// a status field as text, or null when empty
function textOrNull(field) {
    if (field === undefined || field === '') {
        return null;
    }
    return field;
}

// waits ms milliseconds
function wait(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

// Calls onRow with each non-empty row's fields: the text's lines, each trimmed (so a
// CR from a CRLF file goes too) and split on '|'.
// parseRows('UPDATED|17652\nPOOL|tank|ONLINE\n', fields => { ... })
function parseRows(text, onRow) {
    text.split('\n').forEach(line => {
        const row = line.trim();
        if (row !== '') {
            onRow(row.split('|'));
        }
    });
}

// Asks the host for a new status and answers it once written: drops the command's
// trigger, then reads the status file every checkMs until parse() gives a status whose
// updated is at or after the request (so it was read after it), or throws after waitMs
// with what in its message.
// requestHostStatus({ command: 'vm_status', statusFile, parse: parseStatus,
//   waitMs: 10000, checkMs: 150, what: "the guests' status" }) -> parse()'s status
async function requestHostStatus(request) {
    const requested = Date.now();
    await triggerCommand(request.command);
    const waitEnd = requested + request.waitMs;
    while (Date.now() < waitEnd) {
        await wait(request.checkMs);
        const statusText = await readTextOrNull(request.statusFile);
        if (statusText !== null) {
            const status = request.parse(statusText);
            if (status.updated !== null && status.updated >= requested) {
                return status;
            }
        }
    }
    const waitSeconds = request.waitMs / 1000;
    throw new Error(`the Proxmox host did not write ${request.what} within ${waitSeconds} s`);
}

// Adds a GET route that answers readStatus(), never cached, and a failure as 500:
// registerStatusRoute(app, '/api/ups/status', currentStatus, 'UPS status failed')
function registerStatusRoute(app, routePath, readStatus, errorPrefix) {
    app.get(routePath, async (req, res) => {
        try {
            res.set('Cache-Control', 'no-store');
            res.json(await readStatus());
        } catch (error) {
            res.status(500).json(`${errorPrefix}: ${error.message}`);
        }
    });
}

module.exports = {
    RAM_DIR,
    STORE_DIR,
    LOCKS_DIR,
    readTextOrNull,
    triggerCommand,
    numberOrNull,
    textOrNull,
    wait,
    parseRows,
    requestHostStatus,
    registerStatusRoute
};
