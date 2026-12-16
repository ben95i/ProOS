//// Automate Pi API - Controller ////
//
// A Pi's command routes and its server commands. The installer puts this file over
// the server's www/nodeapi/controller.js, with the same two exports:
//   registerCommandRoutes(app)  the module's own routes, from custom.js (each module
//                               that has commands ships config/custom.js)
//   runServerCommand(command, commandArg)
//                               runs one of the Wi-Fi selector's commands for
//                               /api/svrcmd (svrcmd.js), as below
//
// The Wi-Fi selector's commands, each writing its run to its own output file,
// ram/store/<command>.txt (wifilist -> wifilist.txt), emptied first so it holds only
// the newest run. Two runs of one command take turns. As on pve (file-monitor.sh),
// the run's output sits between two marker lines, by which /api/svrcmd follows it:
//   @START|<command>|<epoch ms>
//   @END|<command>|<exit code>|<epoch ms>
//   wifilist           the status and a scan (netmode.sh wifilist)
//   wifistatus         the status alone (netmode.sh wifistatus)
//   wifijoin [base64]  saves a Wi-Fi network and password ("NAME|$|PASSWORD", URL-safe
//                      base64) and joins it, or with none rejoins the saved one;
//                      netmode.sh join goes back if it fails
//   apd                starts the hotspot (netmode.sh apd)
// netmode.sh runs as root, through sudo, which the installer allows for exactly
// these commands (/etc/sudoers.d/www-perms). Any other command is refused before it
// has a file, which svrcmd.js reports as a command that could not be run.

const { spawn } = require('child_process');
const fsPromises = require('fs/promises');
const os = require('os');
const path = require('path');
const { STORE_DIR } = require('./ramdisk');
const { registerCustomRoutes } = require('./custom');

const SUDO = '/usr/bin/sudo';
const SYSTEMD_CAT = '/usr/bin/systemd-cat';
const NETMODE = '/etc/netmode.sh';
// A command's run may take this long (a scan); the page follows its output file
// rather than waiting on the answer. A run stopped at the limit ends with exit code
// 143, as a script stopped by TERM does.
const COMMAND_TIMEOUT = 120000; // in (ms)
const STOPPED_EXIT_CODE = 143;
// an output file's mode, readable by the website
const OUTPUT_MODE = 0o644;
// Where wifijoin leaves the network for netmode.sh join, which reads and deletes it
// (joinCredsPath in netmode.sh). Its folder is the API's own, made by systemd
// (RuntimeDirectory=nodeapi) and readable by the API's user and root only.
const JOIN_SETTINGS_PATH = '/run/nodeapi/wifidata';
const JOIN_SETTINGS_MODE = 0o600;
// the one command that takes an argument, its settings
const WIFI_JOIN_COMMAND = 'wifijoin';

// a run of each command, so a second one waits for it: command -> its promise
const commandRuns = new Map();

// Writes one line of the run's output: await writeLine(outputHandle, 'joining …')
async function writeLine(outputHandle, line) {
    await outputHandle.write(`${line}\n`);
}

// Runs sudo with the arguments, its output and errors going into the output file
// as it runs, and answers its exit code: 0 once it has finished, STOPPED_EXIT_CODE
// when COMMAND_TIMEOUT stopped it. Throws when it cannot be started.
// await runIntoOutput(outputHandle, [NETMODE, 'wifilist']) -> 0
function runIntoOutput(outputHandle, sudoArguments) {
    return new Promise((resolve, reject) => {
        const child = spawn(SUDO, sudoArguments, {
            stdio: ['ignore', outputHandle.fd, outputHandle.fd],
            timeout: COMMAND_TIMEOUT,
            killSignal: 'SIGTERM'
        });
        child.on('error', reject);
        child.on('close', (exitCode, signal) => {
            if (signal !== null) {
                resolve(STOPPED_EXIT_CODE);
                return;
            }
            resolve(exitCode);
        });
    });
}

// Starts sudo with the arguments on its own, to run on after the run ends (netmode.sh
// takes the network down under it): startDetached([NETMODE, 'apd'])
function startDetached(sudoArguments) {
    const child = spawn(SUDO, sudoArguments, { detached: true, stdio: 'ignore' });
    child.on('error', error => {
        console.error(`startDetached: ${sudoArguments.join(' ')}: ${error.message}`);
    });
    child.unref();
}

// Decodes the Wi-Fi selector's settings, URL-safe base64 with @ for =, to the bytes
// of "NAME|$|PASSWORD": decodeJoinSettings('SG9tZXwkfHBhc3N3b3Jk') -> <Buffer …>
function decodeJoinSettings(encodedSettings) {
    const standardBase64 = encodedSettings.replace(/-/g, '+').replace(/_/g, '/').replace(/@/g, '=');
    return Buffer.from(standardBase64, 'base64');
}

// wifilist and wifistatus: netmode.sh's status lines (and scan), straight into the file
async function readWifi(outputHandle, command) {
    return await runIntoOutput(outputHandle, [NETMODE, command]);
}

// wifijoin: leaves the network to join (none rejoins the saved one) for
// netmode.sh join, started to run on after the run, which goes back if it fails.
async function joinWifi(outputHandle, command, encodedSettings) {
    await fsPromises.rm(JOIN_SETTINGS_PATH, { force: true });
    if (encodedSettings !== '') {
        const settings = decodeJoinSettings(encodedSettings);
        await fsPromises.writeFile(JOIN_SETTINGS_PATH, settings, { mode: JOIN_SETTINGS_MODE });
        await writeLine(outputHandle, 'joining a new Wi-Fi network.');
    } else {
        await writeLine(outputHandle, 'rejoining the saved Wi-Fi network.');
    }
    startDetached([SYSTEMD_CAT, '-t', 'netmode', NETMODE, 'join']);
    return 0;
}

// apd: starts the hotspot, which runs on after the run
async function startHotspot(outputHandle) {
    await writeLine(outputHandle, 'enabling access point mode...');
    startDetached([NETMODE, 'apd']);
    return 0;
}

// The Wi-Fi selector's commands: command -> its run (output file, command, argument),
// answering the run's exit code
const WIFI_COMMANDS = {
    wifilist: readWifi,
    wifistatus: readWifi,
    wifijoin: joinWifi,
    apd: startHotspot
};

// Runs a command into its output file between its @START and @END lines, with the
// date and host name after its output when it ran its course, and answers its exit
// code. The file is emptied first, so it holds only this run.
// await runWithOutputFile('wifilist', '') -> 0
async function runWithOutputFile(command, commandArg) {
    const outputPath = path.join(STORE_DIR, `${command}.txt`);
    const outputHandle = await fsPromises.open(outputPath, 'w', OUTPUT_MODE);
    try {
        await outputHandle.chmod(OUTPUT_MODE);
        await writeLine(outputHandle, `@START|${command}|${Date.now()}`);
        let exitCode = STOPPED_EXIT_CODE;
        try {
            exitCode = await WIFI_COMMANDS[command](outputHandle, command, commandArg);
            if (exitCode !== STOPPED_EXIT_CODE) {
                // the run's exit code is the trailer's, as the script it replaces ended
                exitCode = 0;
                await writeLine(outputHandle, `${new Date().toString()} (${os.hostname()})`);
                await writeLine(outputHandle, ' ');
            }
        } finally {
            await writeLine(outputHandle, `@END|${command}|${exitCode}|${Date.now()}`);
        }
        return exitCode;
    } finally {
        await outputHandle.close();
    }
}

// Runs run() once every earlier run of the command has ended, so two runs of one
// command take turns on its output file: withCommandTurn('wifilist', () => …)
function withCommandTurn(command, run) {
    const earlierRun = commandRuns.get(command) || Promise.resolve();
    const thisRun = earlierRun.catch(() => {}).then(run);
    commandRuns.set(command, thisRun);
    thisRun.finally(() => {
        if (commandRuns.get(command) === thisRun) {
            commandRuns.delete(command);
        }
    }).catch(() => {});
    return thisRun;
}

/**
 * Runs one of the Wi-Fi selector's commands (listed at the top of the file) for
 * /api/svrcmd, and answers '' once it has run, or its failure as text holding
 * "exception", which svrcmd.js reports.
 *
 * runServerCommand('wifilist')                       -> ''
 * runServerCommand('wifijoin', 'SG9tZXwkfHBhc3N3b3Jk') -> ''
 * runServerCommand('reboot')                         -> "pi server exception: unknown command: reboot"
 *
 * @param {string} command - wifilist, wifistatus, wifijoin or apd
 * @param {string} commandArg - wifijoin's settings, '' for none; not used by the others
 * @returns {Promise<string>}
 */
async function runServerCommand(command, commandArg = '') {
    if (command === '') {
        return "no argument.";
    }
    let failurePrefix = 'pi server exception';
    let settings = '';
    if (command === WIFI_JOIN_COMMAND) {
        failurePrefix = 'pi wifijoin exception';
        settings = commandArg;
    }
    if (!Object.prototype.hasOwnProperty.call(WIFI_COMMANDS, command)) {
        return `${failurePrefix}: unknown command: ${command}`;
    }
    try {
        const exitCode = await withCommandTurn(command, () => runWithOutputFile(command, settings));
        if (exitCode === STOPPED_EXIT_CODE) {
            return `${failurePrefix}: ${command} was stopped after ${COMMAND_TIMEOUT} ms`;
        }
        return '';
    } catch (error) {
        return `${failurePrefix}: ${error.message}`;
    }
}

/**
 * Adds the module's own command routes to the app (custom.js).
 * @param {object} app - the express app
 */
function registerCommandRoutes(app) {
    registerCustomRoutes(app);
}

module.exports = { registerCommandRoutes, runServerCommand };
