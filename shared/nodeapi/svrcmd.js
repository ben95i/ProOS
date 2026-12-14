//// Automate REST API - Server Commands ////
//
// The Server window's commands (shared/html/server.js), streamed to the page as
// they run:
//   GET /api/svrcmd?cmd=<command>&out=<output file>&arg=<argument>
// starts the command and follows its output file, ram/store/<out>.txt, sending one
// JSON event per line (application/x-ndjson) as the output grows:
//   {"type":"waiting","command":"mnt_arch_region"}  another command holds the
//                                                    file; this one starts after it
//   {"type":"start","command":"unmnt_arch_region"}  the run began
//   {"type":"text","text":"detaching archive...\n"} new output, whole lines
//   {"type":"done","code":0}                         the run ended, its exit code
//   {"type":"error","message":"..."}                 it did not start, or its
//                                                    output was lost
// The command is started as every server command is, through executeMain():
// on the Proxmox host 'server' drops a trigger file that file-monitor.sh runs,
// and on a Pi it runs servercmds.sh ('wifijoin' with its argument, the Pi's
// Wi-Fi selector joining a network). Both write the run's output between two marker lines:
//   @START|<command>|<epoch ms>
//   @END|<command>|<exit code>|<epoch ms>
// A run is the one asked for when its @START names the command and is no older
// than the request, so an earlier run left in the file is never shown as new.
//
// Every page (every user) goes through this API, so it keeps one run per output
// file and hands it to everyone who asks:
//   - a request for the command already running on its file joins that run: it
//     is sent every event so far, then the live ones, and no second run starts;
//   - a request for another command on a file in use (the Archive's attach and
//     detach share regions.txt) is told it is waiting, and starts once
//     that run ends, so no run's output is emptied away while someone is reading
//     it;
//   - a run is followed to its end even when every page has gone, so a page
//     opened later can join it, and the file's next run waits for it.
//
// Mounted with one line in server.js:
//   const { registerSvrCmdRoutes } = require('./svrcmd');
//   registerSvrCmdRoutes(app);

const fsPromises = require('fs/promises');
const path = require('path');
const { query, validationResult } = require('express-validator');
const { executeMain } = require('./controller');
const { STORE_DIR } = require('./ramdisk');

//// settings ////

const ROUTE = '/api/svrcmd';
const BASE_WWW = '/var/www/html';
// a command, as its trigger file is named: mnt_arch_region
const COMMAND_PATTERN = /^[A-Za-z0-9_]+$/;
// The files in ram/store/ a server command's run is written to, and nothing else there
// (the saved state and passfiles share the folder): the Archive's on the server
// (file-monitor.sh outputRoutes), the Wi-Fi selector's on a Pi (servercmds.sh)
const OUTPUT_FILES = ['regions', 'wifilist', 'wifistatus', 'wifijoin', 'apd'];
// the API's character set for a query value (server.js); free text comes as
// URL-safe base64
const ARG_PATTERN = /^[A-Za-z0-9_.#%@&-]*$/;
// the Pi's Wi-Fi join (the Wi-Fi selector), the one command that takes an argument
const WIFI_JOIN_COMMAND = 'wifijoin';
// how often the output file is read while following a run
const POLL_MS = 250;
// how long the run may take to begin once started (the host's own lock on the
// file, or a busy file-monitor)
const START_TIMEOUT = 120000; // in (ms)
// a run going this long is given up on
const RUN_TIMEOUT = 1800000; // in (ms)
const START_MARK = '@START';
const END_MARK = '@END';

// the run on each output file, running or about to: { 'regions': CommandRun }
const activeRuns = new Map();

//// reading a run ////

// Waits a while: await sleep(250)
function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

// Starts a command as the page's Server window would, and answers what the
// controller does: "OK" from the server's trigger, the Pi's own answer, or a
// failure's text. startServerCommand('mnt_arch_region', '') -> "OK"
function startServerCommand(command, commandArg) {
    if (command === WIFI_JOIN_COMMAND) {
        return executeMain(BASE_WWW, WIFI_JOIN_COMMAND, commandArg);
    }
    return executeMain(BASE_WWW, 'server', command);
}

// the bytes kept from just before the read offset, read again on the next read
// to tell an output file that was emptied and refilled past it from one that grew
const TAIL_CHECK_BYTES = 64;

/**
 * Reads an output file's new whole lines, from where the last read ended, so a
 * long run's output is read once rather than on every poll. The file is emptied
 * (or replaced) before each run: a file whose inode changed, that shrank, that
 * went away, or whose bytes before the offset are no longer the ones read there,
 * is read again from its start, and the read says it restarted.
 * const tail = new OutputTail('/var/www/html/ram/store/regions.txt');
 * await tail.readLines() -> { lines: ['@START|mnt_arch_region|1700000000500', 'ok'], restarted: false }
 */
class OutputTail {
    constructor(outputPath) {
        this.outputPath = outputPath;
        this.inode = null;              // the file read, once one has been
        this.offset = 0;                // bytes read so far
        this.partial = Buffer.alloc(0); // the end of a line still being written
        this.tailBytes = Buffer.alloc(0);
    }

    // starts again from the beginning of the file
    reset() {
        this.offset = 0;
        this.partial = Buffer.alloc(0);
        this.tailBytes = Buffer.alloc(0);
    }

    // true when the bytes just before the offset are still the ones read there
    async tailUnchanged(handle) {
        const checkLength = this.tailBytes.length;
        if (checkLength === 0) {
            return true;
        }
        const checkBuffer = Buffer.alloc(checkLength);
        const checkStart = this.offset - checkLength;
        const { bytesRead } = await handle.read(checkBuffer, 0, checkLength, checkStart);
        return bytesRead === checkLength && checkBuffer.equals(this.tailBytes);
    }

    // The whole lines written since the last read: { lines, restarted }.
    async readLines() {
        let handle = null;
        try {
            handle = await fsPromises.open(this.outputPath, 'r');
        } catch (error) {
            if (error.code !== 'ENOENT') {
                throw error;
            }
            // not written yet, or taken away since it was read
            const wasRead = this.inode !== null;
            this.inode = null;
            this.reset();
            return { lines: [], restarted: wasRead };
        }
        try {
            return await this.readFrom(handle);
        } finally {
            await handle.close();
        }
    }

    // readLines() on the opened file
    async readFrom(handle) {
        const stats = await handle.stat();
        let restarted = false;
        if (this.inode !== null) {
            const sameInode = stats.ino === this.inode;
            const notShrunk = stats.size >= this.offset;
            const sameFile = sameInode && notShrunk && await this.tailUnchanged(handle);
            if (!sameFile) {
                restarted = true;
                this.reset();
            }
        }
        this.inode = stats.ino;
        const unreadBytes = stats.size - this.offset;
        if (unreadBytes <= 0) {
            return { lines: [], restarted: restarted };
        }
        const chunk = Buffer.alloc(unreadBytes);
        const { bytesRead } = await handle.read(chunk, 0, unreadBytes, this.offset);
        const newBytes = chunk.subarray(0, bytesRead);
        this.offset += bytesRead;
        const keptTail = Buffer.concat([this.tailBytes, newBytes]);
        this.tailBytes = Buffer.from(keptTail.subarray(-TAIL_CHECK_BYTES));
        const text = Buffer.concat([this.partial, newBytes]);
        // cut at the last newline, whose bytes always end a whole UTF-8 character
        const lastNewline = text.lastIndexOf(0x0A);
        if (lastNewline === -1) {
            this.partial = text;
            return { lines: [], restarted: restarted };
        }
        this.partial = Buffer.from(text.subarray(lastNewline + 1));
        const lines = text.subarray(0, lastNewline).toString('utf8').split('\n');
        return { lines: lines, restarted: restarted };
    }
}

// is this line a run marker (START_MARK or END_MARK) for the command
// isMark(['@END', 'mnt_arch_region', '0', '1700000001000'], END_MARK, 'mnt_arch_region') -> true
function isMark(fields, mark, command) {
    return fields[0] === mark && fields[1] === command;
}

//// one run, shared ////

/**
 * One run of a command on its output file, and the pages following it. Every
 * event sent is kept, so a page joining late is played them all before the
 * live ones. `ended` settles once the run is over, which a request waiting for
 * the file awaits.
 */
class CommandRun {
    constructor(command, outputFile, commandArg) {
        this.command = command;
        this.outputFile = outputFile;
        this.commandArg = commandArg;
        this.lines = [];
        this.viewers = new Set();
        this.finished = false;
        this.ended = new Promise(resolve => {
            this.markEnded = resolve;
        });
    }

    // Sends an event to every page following and keeps it for later ones.
    // run.send({ type: 'text', text: 'detaching archive...\n' })
    send(event) {
        if (this.finished) {
            return;
        }
        const line = JSON.stringify(event) + '\n';
        this.lines.push(line);
        for (const viewer of this.viewers) {
            writeLine(viewer, line);
        }
    }

    // Plays a page every event so far, then follows it with the live ones.
    addViewer(res) {
        for (const line of this.lines) {
            writeLine(res, line);
        }
        if (this.finished) {
            res.end();
            return;
        }
        this.viewers.add(res);
        res.on('close', () => {
            this.viewers.delete(res);
        });
    }

    // Sends the last event, ends every page's stream and frees the output file
    // for its next run.
    finish(event) {
        this.send(event);
        this.finished = true;
        for (const viewer of this.viewers) {
            if (!viewer.writableEnded) {
                viewer.end();
            }
        }
        this.viewers.clear();
        if (activeRuns.get(this.outputFile) === this) {
            activeRuns.delete(this.outputFile);
        }
        this.markEnded();
    }

    // Starts the command and follows its output file until the run ends or fails
    // (see the top), whether or not any page is still following.
    async follow() {
        const outputPath = path.join(STORE_DIR, `${this.outputFile}.txt`);
        const requested = Date.now();
        // the controller's answer, when it says the command could not be run
        let startFailure = null;
        startServerCommand(this.command, this.commandArg)
            .then(answer => {
                const answerText = String(answer);
                if (answerText.includes('exception') || answerText.startsWith('empty')) {
                    startFailure = answerText;
                }
            })
            .catch(error => {
                startFailure = error.message;
            });

        // The run read is the first @START naming the command at or after the
        // request, its output the lines after it up to its @END.
        const tail = new OutputTail(outputPath);
        let started = false;
        while (true) {
            await sleep(POLL_MS);
            const { lines, restarted } = await tail.readLines();
            const elapsed = Date.now() - requested;
            if (started && restarted) {
                return { type: 'error', message: `${this.command}'s output was replaced by a newer run` };
            }
            let newText = '';
            let exitCode = null;
            for (const line of lines) {
                const fields = line.split('|');
                if (!started) {
                    const markTime = Number(fields[2]);
                    if (isMark(fields, START_MARK, this.command) && markTime >= requested) {
                        started = true;
                        this.send({ type: 'start', command: this.command });
                    }
                    continue;
                }
                if (isMark(fields, END_MARK, this.command)) {
                    exitCode = Number(fields[2]);
                    break;
                }
                newText += line + '\n';
            }
            if (newText !== '') {
                this.send({ type: 'text', text: newText });
            }
            if (exitCode !== null) {
                return { type: 'done', code: exitCode };
            }
            if (!started) {
                if (startFailure !== null) {
                    return { type: 'error', message: `${this.command} could not be run: ${startFailure}` };
                }
                if (elapsed > START_TIMEOUT) {
                    return { type: 'error', message: `${this.command} did not start` };
                }
                continue;
            }
            if (elapsed > RUN_TIMEOUT) {
                return { type: 'error', message: `${this.command} is still running; stopped following it` };
            }
        }
    }
}

// writes one event line to a page, unless its stream has ended
function writeLine(res, line) {
    if (!res.destroyed && !res.writableEnded) {
        res.write(line);
    }
}

// Starts a run on a free output file and marks the file as in use.
function startRun(command, outputFile, commandArg) {
    const run = new CommandRun(command, outputFile, commandArg);
    activeRuns.set(outputFile, run);
    run.follow()
        .then(lastEvent => run.finish(lastEvent))
        .catch(error => run.finish({
            type: 'error',
            message: `reading ${command}'s output failed: ${error.message}`
        }));
    return run;
}

// Hands a request its run (see the top): joins the command's run on the file,
// or starts one once the file is free, telling the page while it waits. A
// command asked for always runs, even when its page goes while it waits.
async function followCommand(req, res) {
    const command = req.query.cmd;
    const outputFile = req.query.out;
    const commandArg = req.query.arg || '';
    let viewerGone = false;
    res.writeHead(200, {
        'Content-Type': 'application/x-ndjson',
        'Cache-Control': 'no-store',
        'X-Accel-Buffering': 'no'
    });
    if (res.socket) {
        res.socket.setNoDelay(true);
    }
    res.on('close', () => {
        viewerGone = true;
    });
    // the command last named in a 'waiting' event, so each is sent once
    let waitingFor = null;
    while (true) {
        const current = activeRuns.get(outputFile);
        if (current === undefined) {
            const run = startRun(command, outputFile, commandArg);
            if (!viewerGone) {
                run.addViewer(res);
            }
            return;
        }
        if (current.command === command) {
            if (!viewerGone) {
                current.addViewer(res);
            }
            return;
        }
        if (waitingFor !== current.command) {
            waitingFor = current.command;
            writeLine(res, JSON.stringify({ type: 'waiting', command: current.command }) + '\n');
        }
        await current.ended;
    }
}

//// routes ////

// answers the validation errors, or null when the request is good
function badRequest(req, res) {
    const errs = validationResult(req);
    if (errs.isEmpty()) {
        return null;
    }
    return res.status(400).json({ errors: errs.array() });
}

function registerSvrCmdRoutes(app) {
    app.get(ROUTE, [
        query('cmd').matches(COMMAND_PATTERN),
        query('out').isIn(OUTPUT_FILES),
        query('arg').optional().matches(ARG_PATTERN)
    ], (req, res) => {
        if (badRequest(req, res)) return;
        followCommand(req, res);
    });
}

module.exports = { registerSvrCmdRoutes };
