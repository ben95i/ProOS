//// Automate API - LED Pixels (server) ////
//
// The server's LED routes, every one a GET answered as JSON (apiroutes.js). Each
// sends to every LED host in opts.json (ledHosts), which answers the same route
// (rpi/ledparser.js), or reads the hosts:
//   /api/leds/play/<effect>[?value=]   plays an effect or video (textscroll's settings
//                                      as URL-safe base64 in value); answers "OK" or
//                                      "No answer from <names>"
//   /api/leds/shuffle                  plays one effect from ledShuffle on every host
//   /api/leds/stop · /api/leds/pause   stops or pauses the pixels
//   /api/leds/color?value=<RRGGBB>     shows a colour; answers "OK" at once
//   /api/leds/brightness?value=<0-255> the brightness; answers "OK" at once
//   /api/leds/speed?value=<0-255>      the effect speed, 255 real speed; "OK" at once
//   /api/leds/levels                   the first host's "<brightness>~<speed>": "175~255"
// and, for the Pixels window, the hosts one at a time:
//   /api/leds/hosts                    [{ url: 'http://192.168.1.12:80', name: 'LEDwall' }]
//   /api/leds/hosts/<name>/status      { effect, state, color, brightness, speed }, or
//                                      "No answer from <name>"
//   /api/leds/hosts/<name>/brightness?value=<0-255> · /speed?value=<0-255>   "OK"
// The Pis install rpi/ledparser.js over this file, with the same routes for their own
// pixels. The Shuffle list is the same one the Pis pick from.
const { LED_HOSTS, LED_SHUFFLE } = require('./options');
const { registerCommandRoute, queryText } = require('./apiroutes');

// Every other device call in the API gives up after 3 s as well.
const SEND_TIMEOUT = 3000; // in (ms)
// How long the Control menu waits for the first host to report its level.
const LEVEL_READ_TIMEOUT = 1500; // in (ms)
// How long a command waits on the hosts before the page is answered. A host still
// busy after it is reported as not answering, and its command carries on in the
// background.
const ANSWER_WAIT = 1500; // in (ms)

// The page reads this prefix as "some hosts did not answer" and shows the message
// (LED_NO_ANSWER in dropdowns.js). The Pis' own replies never start with it.
const NO_ANSWER_PREFIX = "No answer from";

// A host's LED routes, below its URL: /api/leds/<route>
const HOST_LED_PATH = '/api/leds/';
// The routes sent to the hosts for the brightness and the speed, with ?value=<0-255>.
// The speed's 255 is real speed and 0 the slowest (rpi/effects/effectspeed.h).
const BRIGHTNESS_ROUTE = "brightness";
const SPEED_ROUTE = "speed";
// the route that shows a colour, which is answered at once like the levels
const COLOR_ROUTE = "color";

// what a host's /api/leds/status (rpi/ledparser.js) may answer
const HOST_STATES = ["off", "active", "paused", "color"];
const HOST_EFFECT_PATTERN = /^[A-Za-z0-9_-]+$/; // an effect name, as in LED_EFFECTS in html/core/opts.js
const HOST_COLOR_PATTERN = /^[0-9A-F]{6}$/;
const LEVEL_MAX = 255;
const LEVEL_PATTERN = /^\d+$/;
// the Control menu's levels from one host: "175~255" (brightness~speed), or "175"
// from a Pi that gives no speed
const CONTROL_LEVELS_PATTERN = /^\d+(~\d*)?$/;

// One send queue per host, kept for the life of the API, by host URL.
const hostLanes = new Map();

// The address of one of a host's LED routes:
// hostRouteURL(host, 'brightness', '120') -> "http://192.168.1.12:80/api/leds/brightness?value=120"
function hostRouteURL(host, route, value = '') {
    const routeURL = `${host.url}${HOST_LED_PATH}${route}`;
    if (value === '') {
        return routeURL;
    }
    const queryString = new URLSearchParams({ value: value }).toString();
    return `${routeURL}?${queryString}`;
}

/**
 * The commands for one host. At most one request is in flight to the host, and at
 * most one command of each kind waits behind it: 'level' for the brightness,
 * 'speed' for the speed, 'scene' for everything else. A newer command replaces the
 * one of its kind that is waiting, so a dragged slider or colour map never builds a
 * queue, the host gets its commands in order, and the last value always lands. A
 * host that is slow or off only holds up its own queue.
 */
class HostLane {
    constructor(host) {
        this.host = host;
        this.busy = false;
        // kind -> { route, value, resolvers }
        this.waiting = new Map();
    }

    // Resolves true once the host has answered the command, or the newer command
    // that replaced it, and false when it did not answer.
    send(kind, route, value) {
        return new Promise(resolve => {
            let resolvers = [resolve];
            const replaced = this.waiting.get(kind);
            if (replaced) {
                // the replaced command is never sent, so whoever was waiting on it
                // hears how its replacement went
                resolvers = replaced.resolvers.concat(resolvers);
            }
            this.waiting.set(kind, { route, value, resolvers });
            this.drain();
        });
    }

    async drain() {
        if (this.busy) {
            return;
        }
        this.busy = true;
        while (this.waiting.size > 0) {
            const [kind, next] = this.waiting.entries().next().value;
            this.waiting.delete(kind);
            const answered = await this.request(next.route, next.value);
            for (const resolve of next.resolvers) {
                resolve(answered);
            }
        }
        this.busy = false;
    }

    async request(route, value) {
        const url = hostRouteURL(this.host, route, value);
        for (let attempt = 1; attempt <= 2; attempt++) {
            try {
                const response = await fetch(url, { signal: AbortSignal.timeout(SEND_TIMEOUT) });
                // the body is read through so the connection can be reused
                await response.text();
                return response.ok;
            } catch (error) {
                // A failure that comes at once, such as a kept-alive connection the
                // Pi has since closed, is worth one more try. A host that timed out
                // would only time out again.
                if (error.name === 'TimeoutError') {
                    return false;
                }
            }
        }
        return false;
    }
}

// The host's send queue, made on first use: laneFor(host).send('scene', 'stop', '')
function laneFor(host) {
    let lane = hostLanes.get(host.url);
    if (!lane) {
        lane = new HostLane(host);
        hostLanes.set(host.url, lane);
    }
    lane.host = host;
    return lane;
}

// The queue kind a route waits in: routeKind('brightness') -> 'level',
// routeKind('speed') -> 'speed', routeKind('play/maze') -> 'scene'
function routeKind(route) {
    if (route === BRIGHTNESS_ROUTE) {
        return "level";
    }
    if (route === SPEED_ROUTE) {
        return "speed";
    }
    return "scene";
}

// Sends one route to every host at once. The brightness, the speed and colours are
// sent many times a second while they are dragged, so the page is answered at once
// for those; anything else waits up to ANSWER_WAIT and names the hosts that did not
// answer.
async function sendToAllHosts(hosts, route, value) {
    const kind = routeKind(route);
    const sends = hosts.map(host => laneFor(host).send(kind, route, value));
    const answeredAtOnce = kind !== "scene" || route === COLOR_ROUTE;
    if (answeredAtOnce) {
        return "OK";
    }
    let deadline;
    const timedOut = new Promise(resolve => {
        deadline = setTimeout(() => resolve(false), ANSWER_WAIT);
    });
    const answers = await Promise.all(sends.map(sent => Promise.race([sent, timedOut])));
    clearTimeout(deadline);
    const silentHosts = hosts.filter((host, index) => answers[index] === false);
    if (silentHosts.length === 0) {
        return "OK";
    }
    const silentNames = silentHosts.map(host => host.name).join(", ");
    return `${NO_ANSWER_PREFIX} ${silentNames}`;
}

// Asks one host for its brightness and speed and answers them as text,
// "<brightness>~<speed>", each "0" to "255": "175~255". Throws when the host does
// not answer with a brightness within LEVEL_READ_TIMEOUT.
async function readHostLevel(host) {
    const url = hostRouteURL(host, 'levels');
    const response = await fetch(url, { signal: AbortSignal.timeout(LEVEL_READ_TIMEOUT) });
    const levels = (await response.text()).replace(/[\\"]/g, "").trim();
    if (!response.ok || !CONTROL_LEVELS_PATTERN.test(levels)) {
        throw new Error(`${host.name} answered ${levels}`);
    }
    return levels;
}

// a level a host answered, 0-255, or null for none: hostLevel(128) -> 128
function hostLevel(level) {
    const isLevel = Number.isInteger(level) && level >= 0 && level <= LEVEL_MAX;
    if (isLevel) {
        return level;
    }
    return null;
}

// Asks one host what it is showing, how bright and how fast, and answers it
// checked, so only these values ever reach the page:
//   { effect: "maze", state: "active", color: null, brightness: 128, speed: 255 }
// effect and color are null where they do not apply, and speed is null from a Pi
// that gives none. Throws when the host does not answer with a status and a
// brightness within LEVEL_READ_TIMEOUT.
async function readHostStatus(host) {
    const url = hostRouteURL(host, 'status');
    const response = await fetch(url, { signal: AbortSignal.timeout(LEVEL_READ_TIMEOUT) });
    const status = await response.json();
    if (!response.ok || status === null || typeof status !== 'object') {
        throw new Error(`${host.name} answered no status`);
    }
    const brightness = hostLevel(status.brightness);
    const speed = hostLevel(status.speed);
    if (brightness === null || !HOST_STATES.includes(status.state)) {
        throw new Error(`${host.name} answered an unreadable status`);
    }
    let effect = null;
    if (typeof status.effect === 'string' && HOST_EFFECT_PATTERN.test(status.effect)) {
        effect = status.effect;
    }
    let color = null;
    if (typeof status.color === 'string' && HOST_COLOR_PATTERN.test(status.color)) {
        color = status.color;
    }
    return { effect, state: status.state, color, brightness, speed };
}

// Asks every host for the brightness and speed at once and answers with the first
// levels that come back, "175~255", so one host that is off does not hold up the menu.
async function readLevel(hosts) {
    const reads = hosts.map(host => readHostLevel(host));
    try {
        return await Promise.any(reads);
    } catch (error) {
        return "no LED host answered";
    }
}

// The host named hostName, or null: findHost(hosts, 'LEDwall')
function findHost(hosts, hostName) {
    const host = hosts.find(candidate => candidate.name === hostName);
    if (!host) {
        return null;
    }
    return host;
}

// Reads the status of the one host named hostName, for the Pixels window, which
// asks each host on its own so a host that is off only leaves its own box empty.
// readNamedHostStatus(hosts, 'LEDwall') -> readHostStatus()'s object, or "No answer from LEDwall"
async function readNamedHostStatus(hosts, hostName) {
    const host = findHost(hosts, hostName);
    if (host === null) {
        return `no LED host named ${hostName}`;
    }
    try {
        return await readHostStatus(host);
    } catch (error) {
        return `${NO_ANSWER_PREFIX} ${host.name}`;
    }
}

// Sets the brightness or the speed of the one host named hostName, through the
// host's own queue as the same kind the Control menu's slider sends, so the two
// never race on one host.
// setNamedHostLevel(hosts, 'LEDwall', 'brightness', '120') -> "OK" once LEDwall has taken it
async function setNamedHostLevel(hosts, hostName, levelRoute, level) {
    const host = findHost(hosts, hostName);
    if (host === null) {
        return `no LED host named ${hostName}`;
    }
    if (!LEVEL_PATTERN.test(level)) {
        return `invalid level ${level}`;
    }
    const kind = routeKind(levelRoute);
    const answered = await laneFor(host).send(kind, levelRoute, level);
    if (answered) {
        return "OK";
    }
    return `${NO_ANSWER_PREFIX} ${host.name}`;
}

// Picks the Shuffle effect here, so every host plays the same one, as its play
// route. Without the list, each host is sent "shuffle" and picks its own.
function pickShuffleRoute() {
    if (LED_SHUFFLE.length === 0) {
        return "shuffle";
    }
    const randomIndex = Math.floor(Math.random() * LED_SHUFFLE.length);
    const effect = LED_SHUFFLE[randomIndex];
    return `play/${effect}`;
}

// Runs useHosts(hosts) with the LED hosts, answering when there are none, and any
// failure, as text:
// withLedHosts(hosts => readLevel(hosts)) -> "175~255", or "no LED hosts in opts.json"
async function withLedHosts(useHosts) {
    try {
        const hosts = LED_HOSTS;
        if (hosts.length === 0) {
            return "no LED hosts in opts.json";
        }
        return await useHosts(hosts);
    } catch (error) {
        return `An error occurred while parsing LED configuration: ${error.message}`;
    }
}

/**
 * Sends one LED route to every host, as the rooms' scenes do:
 * sendLedCommand('play/abstract') -> "OK", or "No answer from LEDwall"
 * sendLedCommand('stop')
 * @param {string} route - the hosts' route below /api/leds/
 * @param {string} value - its ?value=, '' for none
 * @returns {Promise<string>}
 */
function sendLedCommand(route, value = '') {
    return withLedHosts(hosts => sendToAllHosts(hosts, route, value));
}

// Adds a route below /api/leds/ whose answer uses the hosts (withLedHosts()):
// registerHostsRoute(app, 'stop', (hosts) => sendToAllHosts(hosts, 'stop', ''))
function registerHostsRoute(app, route, useHosts) {
    registerCommandRoute(app, `/api/leds/${route}`, request => {
        return withLedHosts(hosts => useHosts(hosts, request));
    });
}

/**
 * Adds the LED routes (listed at the top of the file) to the app.
 * @param {object} app - the express app
 */
function registerLedRoutes(app) {
    registerHostsRoute(app, 'play/:effect', (hosts, request) => {
        const route = `play/${request.params.effect}`;
        return sendToAllHosts(hosts, route, queryText(request, 'value'));
    });
    registerHostsRoute(app, 'shuffle', (hosts, request) => {
        return sendToAllHosts(hosts, pickShuffleRoute(), queryText(request, 'value'));
    });
    ['stop', 'pause', COLOR_ROUTE, BRIGHTNESS_ROUTE, SPEED_ROUTE].forEach(route => {
        registerHostsRoute(app, route, (hosts, request) => {
            return sendToAllHosts(hosts, route, queryText(request, 'value'));
        });
    });
    registerHostsRoute(app, 'levels', hosts => readLevel(hosts));
    // the host list is answered even when it is empty
    registerCommandRoute(app, '/api/leds/hosts', () => LED_HOSTS);
    registerHostsRoute(app, 'hosts/:name/status', (hosts, request) => {
        return readNamedHostStatus(hosts, request.params.name);
    });
    [BRIGHTNESS_ROUTE, SPEED_ROUTE].forEach(levelRoute => {
        registerHostsRoute(app, `hosts/:name/${levelRoute}`, (hosts, request) => {
            return setNamedHostLevel(hosts, request.params.name, levelRoute, queryText(request, 'value'));
        });
    });
}

module.exports = { registerLedRoutes, sendLedCommand };
