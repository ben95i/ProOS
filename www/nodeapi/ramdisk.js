//// Automate REST API - the host's RAM disk ////
//
// What the routes that work through the Proxmox host's scripts share: the RAM disk they
// trade files in, the trigger file that starts a host command, the answer to an action
// started that way, and the wait for a status file the host rewrites. The host's
// file-monitor claims each ram/<command>.txt and runs the command, which writes its
// files back into the RAM disk's store/. See README.md, *Website → host commands*.

const fsPromises = require('fs/promises');
const path = require('path');
const { wait } = require('./utilities');

// The host's RAM disk, bind-mounted into the automate LXC. Its top level holds only the
// trigger files, and file-monitor does not watch its folders: the data files are in
// store/ and the host scripts' lock files in locks/.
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

// Starts an action's host command by dropping its trigger, and answers that it started,
// with the details and requested, the epoch ms the host's job will not begin before. A
// caller that must note the time before the trigger is dropped gives it.
// startHostAction('bkp_attach', { action: 'attach' })
// -> { result: 'started', action: 'attach', requested: 1765200000000 }
async function startHostAction(command, details, requested = Date.now()) {
    await triggerCommand(command);
    return { result: 'started', ...details, requested: requested };
}

// Asks the host for a new status and answers it once written: drops the command's
// trigger, then reads the status file every checkMs until parse() gives a status whose
// updated is at or after the request, or throws after waitMs with what in its message.
// requestHostStatus({ command, statusFile, parse, waitMs, checkMs, what }) -> parse()'s status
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
    startHostAction,
    requestHostStatus,
    registerStatusRoute
};
