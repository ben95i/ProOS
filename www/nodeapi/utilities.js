//// Automate API - shared utilities ////
//
// What several API modules share and none of them owns: the small helpers (waiting,
// text and command tables), the status files' rows, the one ping, a Pi's task queue
// and GPIO call, the command routes' plumbing (registerCommandRoute and what goes
// with it) and the JSON-lines event streams. The same file on the server and every
// Pi, where rpi/controller.js, rpi/ledparser.js and a module's custom.js use it too.
//   const { registerCommandRoute, queryText } = require('./utilities');
//   const { EventBroadcast, beginEventStream, writeLine } = require('./utilities');
//   const { wait, isNumeric, hasCommand, localPing } = require('./utilities');
// It requires no other API module, so any of them may require it.

const { execFile } = require('child_process');
const util = require('util');
const { validationResult } = require('express-validator');
const execFileAsync = util.promisify(execFile);

//// helpers ////

// waits ms milliseconds
function wait(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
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
// What the readers of the host's status files share (backup.js, vms.js, disks.js,
// ups.js, pvestatus.js): a field as a number or as text, the file's rows, and the
// rows read into a status by a table of readers, one per row name.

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
// const ROW_READERS = {
//     UPDATED: readUpdatedRow,
//     GUEST: (status, fields) => { status.guests.push(parseGuest(fields)); }
// };
// parseStatusRows('UPDATED|17652\nGUEST|100|qemu\n', { updated: null, guests: [] }, ROW_READERS)
// -> { updated: 17652, guests: [{ id: 100, type: 'qemu' }] }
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
 * Pings an address once.
 * localPing('192.168.1.14') -> "1" when it answered, "0" when it did not
 * @param {string} ip - the IPv4 address or host name to ping
 * @param {string} maxWait - how long to wait for the reply, in (sec): "0.25"
 * @returns {Promise<string>} "1" or "0"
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

//// a Pi's task queue and GPIO ////
//
// What the Pi modules with a serial line share (brpi's and ledwall's custom.js): the
// queue its requests wait in, and the call that sets a GPIO output.

// A queue that runs tasks one at a time, in the order they were added, with at most
// maxQueueSize waiting. Each queue made has its own tasks, so each module makes its own
// with its own limit. It answers the function that adds a task: its promise settles as
// the task (a function answering a promise) does, or is rejected at once while the
// queue is full.
// const enqueueTask = serialTaskQueue(8);
// enqueueTask(() => sendToSerialLine('01005')) -> the task's answer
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
// The route plumbing every module shares: registerCommandRoute, the API text check,
// badRequest for express-validator routes, singleFlight, one read shared by
// every caller while it runs, and heldReads, reads also shared for a while after.
// The one way a command route is added, on the server, on every Pi (rpi/controller.js
// and each module's custom.js) and for the LED routes (ledparser.js):
//   registerCommandRoute(app, '/api/livingrm/stereo/:command', request => …)
// Every route is a GET. Its path values and query values must be API text (the
// characters below; free text comes as URL-safe base64 with @ for =), or the request
// is answered 400 with the values that failed. The answer is sent as JSON with 200,
// a command's own failure included (as text), an UnknownCommandError as 404, and
// any other exception as 500.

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
// a call made before it settles gets the same promise. Nothing is kept once it
// settles. const currentStatus = singleFlight(requestStatus)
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
// reuseMs after it has settled, gets that one read's promise, so several pages polling
// one status read its devices once. A failed read is not kept. forget() drops every
// read held, so the next call reads afresh; a command that changes what a read
// answers calls it.
// const statusReads = heldReads(2000);
// statusReads.read('bedrm', () => readBedroomStatus()) -> the status's promise
// statusReads.forget()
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
 * Adds GET routePath to the app, answered by answerRequest(request) (a value or a
 * promise of one), sent as JSON.
 *
 * registerCommandRoute(app, '/api/leds/brightness', request => setBrightness(queryText(request, 'value')))
 *
 * @param {object} app - the express app
 * @param {string} routePath - the route, with :name for path values
 * @param {function} answerRequest - answers the request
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
// What the routes that stream events to the page share (netscan.js, svrcmd.js):
// the JSON-lines answer's headers, and EventBroadcast, one stream of events and
// the pages following it.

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
 * One stream of events and the pages following it. Every event sent is kept, so a
 * page joining late is played them all before the live ones; finish() sends the
 * last event and ends every page's stream. The response handed to addViewer() must
 * already have its headers (beginEventStream()).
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
    numberOrNull,
    textOrNull,
    parseRows,
    parseStatusRows,
    readUpdatedRow,
    localPing,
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
