//// Automate API - JSON-lines event streams ////
//
// What the routes that stream events to the page share (netscan.js, svrcmd.js):
// the JSON-lines answer's headers, and EventBroadcast, one stream of events and
// the pages following it.
//   const { EventBroadcast, beginEventStream, writeLine } = require('./eventstream');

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

module.exports = { EventBroadcast, beginEventStream, writeLine };
