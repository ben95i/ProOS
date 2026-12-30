//// Automate API - Command Routes ////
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

const { validationResult } = require('express-validator');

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

module.exports = {
    registerCommandRoute,
    queryText,
    badRequest,
    singleFlight,
    heldReads,
    UnknownCommandError,
    API_TEXT_PATTERN
};
