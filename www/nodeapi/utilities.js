//// Automate API - shared utilities ////
//
// What several API modules share and none of them owns: the small helpers, the status
// files' rows, the one ping, a Pi's serial queue and GPIO call, the command routes'
// plumbing and the JSON-lines event streams. The same file runs on the server and
// every Pi, where rpi/controller.js, rpi/ledparser.js and a module's custom.js use it
// too. It requires no other API module, so any of them may require it.
// See www/CLAUDE.md, *Modules*.

const { execFile } = require('child_process');
const util = require('util');
const { validationResult } = require('express-validator');
const execFileAsync = util.promisify(execFile);

//// helpers ////

// waits ms milliseconds
function wait(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

// Everything a failed child process can tell, on one line:
// processProgramError(error) -> "Command failed with code 1 (Signal: NONE) : Message: …"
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
    const lines = [`Command failed with code ${code} (Signal: ${signal})`];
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

// True when table has its own entry for command (never one from Object's prototype):
// hasCommand({ volup: '15011' }, 'volup') -> true
function hasCommand(table, command) {
    return Object.prototype.hasOwnProperty.call(table, command);
}

//// status rows ////
//
// What the readers of the host's status files share: a field as a number or as text,
// the file's rows, and the rows read into a status by a table of readers.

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

// Reads a status file's rows into status and answers it: each row is handed, with the
// status, to the reader the table has under the row's name (its first field), and a
// row the table does not name is left out. A reader checks its own row's field count.
// parseStatusRows('UPDATED|17652\n', { updated: null }, { UPDATED: readUpdatedRow }) -> { updated: 17652 }
function parseStatusRows(statusText, status, rowReaders) {
    parseRows(statusText, fields => {
        const rowName = fields[0];
        if (hasCommand(rowReaders, rowName)) {
            const readRow = rowReaders[rowName];
            readRow(status, fields);
        }
    });
    return status;
}

// The reader of the UPDATED row most status files begin with, the host's epoch ms as a
// number, or null when it is empty or no number: 'UPDATED|1765200000000' -> status.updated
function readUpdatedRow(status, fields) {
    status.updated = numberOrNull(fields[1]);
}

//// ping ////
//
// One ping, shared by rooms.js (the PCs' power state) and netscan.js (the
// LAN Scanner's tracked hosts).

const PING_TIMEOUT = 2500;     // in (ms), the whole ping process
const MAX_PING_WAIT = "0.45";   // in (sec), for the one reply, unless the caller gives one

/**
 * Pings an address or host name once, waiting maxWait (seconds, as text) for the reply.
 * localPing('192.168.1.14') -> "1" when it answered, "0" when it did not
 */
async function localPing(ip, maxWait = MAX_PING_WAIT) {
    try {
        await execFileAsync('/usr/bin/ping',
            ['-4', '-A', '-c', '1', '-i', maxWait, '-W', maxWait, ip], {
            timeout: PING_TIMEOUT
        });
        return "1";
    } catch (error) {
        return "0";
    }
}

//// a Pi's serial line and GPIO ////
//
// What the Pi modules with a serial line share: the send of one code to a board, the
// queue its requests wait in, and the call that sets a GPIO output.

// the program that sends a serial code to a board and prints its reply, and how long a
// send may take before it is given up on
const ZTERMCOM = '/usr/bin/ztermcom';
const SERIAL_TIMEOUT = 4500; // in (ms)

// Sends one serial code to the board on a port and answers the board's reply, or why
// the send failed. A module sends through its line's queue (serialTaskQueue()), so one
// code is on a line at a time:
// sendSerialCode('/dev/ttyUSB0', '01005') -> "1"
async function sendSerialCode(port, code) {
    try {
        const { stdout } = await execFileAsync(ZTERMCOM, [port, code], { timeout: SERIAL_TIMEOUT });
        return stdout;
    } catch (error) {
        return processProgramError(error);
    }
}

// A queue that runs tasks one at a time, in the order added, with at most maxQueueSize
// waiting. It answers the function that adds a task, whose promise settles as the task
// does, or is rejected at once while the queue is full.
// serialTaskQueue(8)(() => sendToSerialLine('01005')) -> the task's answer
function serialTaskQueue(maxQueueSize) {
    const fifoQueue = [];
    let isQueueProcessing = false;

    async function processQueue() {
        if (isQueueProcessing) return;
        isQueueProcessing = true;
        while (fifoQueue.length > 0) {
            const { executeTask, resolve, reject } = fifoQueue.shift();
            try {
                resolve(await executeTask());
            } catch (error) {
                reject(error);
            }
        }
        isQueueProcessing = false;
    }

    function enqueueTask(executeTask) {
        return new Promise((resolve, reject) => {
            if (fifoQueue.length >= maxQueueSize) {
                return reject(new Error("Server busy: serial queue limit reached"));
            }
            fifoQueue.push({ executeTask, resolve, reject });
            processQueue();
        });
    }

    return enqueueTask;
}

// Sets a GPIO output through the Pi's gposerver (127.0.0.1:8770), giving up after
// half a second; a failure is only logged. callGPIO("12", "HIGH"), the state HIGH,
// LOW or TOGGLE
async function callGPIO(pin, state) {
    try {
        await fetch(`http://127.0.0.1:8770/gpio?pin=${pin}&state=${state}`, { 
            signal: AbortSignal.timeout(500) 
        });
    } catch (error) {
        console.error(`GPIO request failed for pin ${pin}: ${error.message}`);
    }
}

//// command routes ////
//
// The route plumbing every module shares, registerCommandRoute being the one way a
// command route is added, on the server and every Pi. See www/CLAUDE.md, *Node API*.

// what a path or query value may hold
const API_TEXT_PATTERN = /^[A-Za-z0-9_.#%@&-]*$/;

// Thrown by a route's answer when its path names nothing the route knows:
// throw new UnknownCommandError('no scene named party') -> 404 "no scene named party"
class UnknownCommandError extends Error {}

// The values of one request location that are not API text, as
// express-validator listed them: invalidValues({ value: 'a b' }, 'query')
// -> [{ type: 'field', location: 'query', path: 'value', value: 'a b', msg: 'Invalid value' }]
function invalidValues(values, location) {
    const failures = [];
    for (const [name, value] of Object.entries(values)) {
        let texts = [value];
        if (Array.isArray(value)) {
            texts = value;
        }
        const allText = texts.every(text => typeof text === 'string' && API_TEXT_PATTERN.test(text));
        if (!allText) {
            failures.push({ type: 'field', location: location, path: name, value: value, msg: 'Invalid value' });
        }
    }
    return failures;
}

// A query value as text, or '' when it is missing or given more than once:
// queryText(request, 'value') -> '120'
function queryText(request, name) {
    const value = request.query[name];
    if (typeof value !== 'string') {
        return '';
    }
    return value;
}

// Answers an express-validator route's validation errors as 400, or null when the
// request is good: if (badRequest(req, res)) return;
function badRequest(req, res) {
    const errs = validationResult(req);
    if (errs.isEmpty()) {
        return null;
    }
    return res.status(400).json({ errors: errs.array() });
}

// One read shared by every caller while it runs: the first call starts read(), and
// a call made before it settles gets the same promise, nothing being kept after.
// singleFlight(requestStatus) -> currentStatus, a function answering the one read's promise
function singleFlight(read) {
    let inFlight = null;
    return function sharedRead() {
        if (inFlight === null) {
            inFlight = Promise.resolve(read()).finally(() => {
                inFlight = null;
            });
        }
        return inFlight;
    };
}

// Reads shared by key: every caller asking for a key while its read runs, and for
// reuseMs after it has settled, gets that one read's promise, a failed read not being
// kept. forget() drops every read held, for a command that changes what a read answers.
// statusReads.read('bedrm', () => readBedroomStatus()) -> the status's promise
function heldReads(reuseMs) {
    // key -> { reading: its promise, settledAt: epoch ms, or null in flight }
    const reads = new Map();

    // the read held for the key while it is in flight or still fresh, or a new one
    function read(key, startRead) {
        const heldRead = reads.get(key);
        if (heldRead) {
            if (heldRead.settledAt === null) {
                return heldRead.reading;
            }
            const heldAgeMs = Date.now() - heldRead.settledAt;
            if (heldAgeMs < reuseMs) {
                return heldRead.reading;
            }
        }
        const newRead = {
            reading: startRead(),
            settledAt: null
        };
        reads.set(key, newRead);
        newRead.reading.then(() => {
            newRead.settledAt = Date.now();
        }, () => {
            if (reads.get(key) === newRead) {
                reads.delete(key);
            }
        });
        return newRead.reading;
    }

    // drops every read held
    function forget() {
        reads.clear();
    }

    return { read, forget };
}

/**
 * Adds GET routePath (with :name for path values) to the app, answered by
 * answerRequest(request), a value or a promise of one, sent as JSON.
 *
 * registerCommandRoute(app, '/api/leds/brightness', request => setBrightness(queryText(request, 'value')))
 */
function registerCommandRoute(app, routePath, answerRequest) {
    app.get(routePath, async (request, response) => {
        const pathFailures = invalidValues(request.params, 'params');
        const queryFailures = invalidValues(request.query, 'query');
        const failures = pathFailures.concat(queryFailures);
        if (failures.length > 0) {
            return response.status(400).json({ errors: failures });
        }
        try {
            const answer = await answerRequest(request);
            response.status(200).json(answer);
        } catch (error) {
            if (error instanceof UnknownCommandError) {
                return response.status(404).json(error.message);
            }
            response.status(500).json(`internal server error: ${error.message}`);
        }
    });
}

//// JSON-lines event streams ////
//
// What the routes that stream events to the page share (netscan.js, svrcmd.js): the
// answer's headers, and EventBroadcast, one stream of events and the pages following it.

// Begins a JSON-lines answer: one JSON event per line, never cached or buffered,
// each line sent the moment it is written.
function beginEventStream(res) {
    res.writeHead(200, {
        'Content-Type': 'application/x-ndjson',
        'Cache-Control': 'no-store',
        'X-Accel-Buffering': 'no'
    });
    if (res.socket) {
        res.socket.setNoDelay(true);
    }
}

// writes one event line to a page, unless its stream has ended
function writeLine(res, line) {
    if (!res.destroyed && !res.writableEnded) {
        res.write(line);
    }
}

/**
 * One stream of events and the pages following it, every event kept so that a page
 * joining late is played them all before the live ones. The response handed to
 * addViewer() must already have its headers (beginEventStream()).
 */
class EventBroadcast {
    constructor() {
        this.lines = [];
        this.viewers = new Set();
        this.finished = false;
    }

    // Sends an event to every page following and keeps it for later ones.
    // stream.send({ type: 'text', text: 'detaching archive...\n' })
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

    // Plays a page every event so far, then keeps it on the live ones until the
    // stream ends or the page goes.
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

    // Sends the last event ('done' or 'error') and ends every page's stream.
    finish(event) {
        this.send(event);
        this.finished = true;
        for (const viewer of this.viewers) {
            if (!viewer.writableEnded) {
                viewer.end();
            }
        }
        this.viewers.clear();
    }
}

module.exports = {
    wait,
    isNumeric,
    splitByDelimiter,
    padOctet,
    hasCommand,
    processProgramError,
    numberOrNull,
    textOrNull,
    parseRows,
    parseStatusRows,
    readUpdatedRow,
    localPing,
    sendSerialCode,
    serialTaskQueue,
    callGPIO,
    registerCommandRoute,
    queryText,
    badRequest,
    singleFlight,
    heldReads,
    UnknownCommandError,
    API_TEXT_PATTERN,
    EventBroadcast,
    beginEventStream,
    writeLine
};
