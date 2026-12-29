//// Automate Pi API - Bedroom Pi (brpi) ////
//
// The Bedroom Pi's routes (registerCustomRoutes, at the end): the amp on /dev/ttyUSB0,
// the bedroom hub on /dev/ttyAMA0 (both through ztermcom, one FIFO queue), the relax
// sounds (an mpv this API starts and stops itself) and the activity LED, flashed on
// every request. The installer copies this file over rpi/custom.js.

const { execFile, spawn } = require('child_process');
const path = require('path');
const util = require('util');
const execFileAsync = util.promisify(execFile);
const { registerCommandRoute, queryText } = require('./apiroutes');

const PROCESS_TIMEOUT = 4500;
const MAX_QUEUE_SIZE = 8;

const USB_SERIAL = '/dev/ttyUSB0';
const HW_SERIAL = '/dev/ttyAMA0';

const LED_PIN = 12; // GPIO LED
const LED_FLASH_TIME = 80; // in (ms)
let isLEDflashing = false;

const ZTERM = '/usr/bin/ztermcom';

// the relax sounds' player, and the program that reads a sound's length
const MPV = '/usr/bin/mpv';
const FFPROBE = '/usr/bin/ffprobe';
// where the sounds are, on the files server's Media share (autofs): the sound "rain-2"
// is the file Rain-2.mp3
const RELAX_SOUND_FOLDER = '/mnt/smb/Media/Sounds/Relaxation';
const RELAX_SOUND_EXTENSION = '.mp3';
// what a sound's name may hold, so it names a file in that folder and nothing else
const RELAX_SOUND_PATTERN = /^[a-z0-9][a-z0-9-]*$/;
// each pass of a sound fades in and out over this long (in seconds)
const RELAX_FADE_SECONDS = 3;
// a player still running this long after its start counts as playing (in ms)
const RELAX_START_SETTLE_MS = 500;
// a player told to stop is killed once it has taken this long (in ms)
const RELAX_STOP_LIMIT_MS = 2000;
// while a sound plays, how often the amp is checked to still be on (in ms)
const RELAX_AMP_CHECK_MS = 5 * 60 * 1000;
// the amp's power status (serial code 01005) that says it is off
const AMP_POWER_OFF = '0';
// how much of the player's last error output is kept for a failure's message
const RELAX_ERROR_TEXT_MAX = 300;
// /api/relax/status: "0" while nothing plays, and with the sound after a "~" ("1~rain")
// "1" while it plays, and "starting" from a play being asked for until its player runs
// (or fails)
const RELAX_STOPPED = '0';
const RELAX_PLAYING = '1';
const RELAX_STARTING = 'starting';
const RELAX_OK = 'OK';

// The sound playing, or null: { sound: 'rain', player: its mpv process, exited: a
// promise settled once the process has gone, errorText: the end of what it printed,
// stopping: true once this API has told it to stop, ampCheck: the timer of its amp
// check }.
// It is set only while the process runs, so the status is never ahead of the player.
let relaxPlaying = null;
// the relax plays and stops, run one at a time in the order they were asked for
let relaxQueue = Promise.resolve();
// The play asked for last while it, or a play or stop before it, is still under way,
// or null: { sound: 'rain' }. The status answers it ahead of relaxPlaying, and a stop
// asked for after it ends it.
let relaxStarting = null;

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
        if (fifoQueue.length >= MAX_QUEUE_SIZE) {
            return reject(new Error("Server busy: serial queue limit reached"));
        }
        fifoQueue.push({ executeTask, resolve, reject });
        processQueue();
    });
}

function processProgramError(error, separator = ' : ') {
    if (!error) return 'Unknown error occurred';
    if (typeof error === 'string') return error;
    const stderr = (typeof error.stderr === 'string' ? error.stderr : '').trim();
    const stdout = (typeof error.stdout === 'string' ? error.stdout : '').trim(); 
    const code = error.code || 'UNKNOWN';
    const signal = error.signal || 'NONE';
    const baseMessage = (error.message || '').trim();
    return [
        `Command failed with code ${code} (Signal: ${signal})`,
        baseMessage ? `Message: ${baseMessage}` : null,
        stderr ? `stderr: ${stderr}` : null,
        stdout ? `stdout: ${stdout}` : null
    ].filter(Boolean).join(separator);
}

// FIFO queue
async function ztermCom(port, cmd) {
    const executeTask = async () => {
        try { // serial transmission
            const { stdout } = await execFileAsync(ZTERM, [port, cmd], { timeout: PROCESS_TIMEOUT });
            return stdout;
        } catch (error) {
            return processProgramError(error);
        }
    };
    return enqueueTask(executeTask);
}

async function callGPIO(pin, state) {
    try {
        await fetch(`http://127.0.0.1:8770/gpio?pin=${pin}&state=${state}`, { 
            signal: AbortSignal.timeout(500) 
        });
    } catch (error) {
        console.error(`GPIO request failed for pin ${pin}: ${error.message}`);
    }
}

async function flashLED() {
    if (isLEDflashing) return;
    isLEDflashing = true;
    await callGPIO(LED_PIN, "HIGH");
    await new Promise(resolve => setTimeout(resolve, LED_FLASH_TIME));
    await callGPIO(LED_PIN, "LOW");
    isLEDflashing = false;
}

function padOctet(value) {
  return String(value).padStart(3, "0");
}

function hexToRgb(hex_in) {
  const hex = hex_in.replace(/^#/, '');
  return { 
    red: padOctet(parseInt(hex.substring(0, 2), 16)), 
    green: padOctet(parseInt(hex.substring(2, 4), 16)), 
    blue: padOctet(parseInt(hex.substring(4, 6), 16)) 
  };
}

//// relax sounds ////

// Resolves after a time: await wait(500)
function wait(milliseconds) {
    return new Promise(resolve => setTimeout(resolve, milliseconds));
}

// Runs a relax task once every one asked for before it has finished, and answers what
// it answers, so no two ever overlap: runRelaxTask(() => stopRelaxPlayer())
function runRelaxTask(relaxTask) {
    const taskRun = relaxQueue.then(relaxTask);
    // the queue itself never fails, or one failed task would stop every later one
    relaxQueue = taskRun.catch(() => {});
    return taskRun;
}

// Runs a relax play or stop in its turn (runRelaxTask()). starting is the sound a play
// starts ({ sound: 'rain' }), which the status says is starting from now until the
// task has ended, or null for a stop, after which nothing is starting:
// queueRelaxTask(() => stopRelaxPlayer(), null)
function queueRelaxTask(relaxTask, starting) {
    relaxStarting = starting;
    return runRelaxTask(relaxTask).finally(() => {
        // a later play's sound stays until that play ends
        if (starting !== null && relaxStarting === starting) {
            relaxStarting = null;
        }
    });
}

// A sound's file: relaxSoundFile('rain-2') -> '/mnt/smb/Media/Sounds/Relaxation/Rain-2.mp3'
function relaxSoundFile(sound) {
    const firstLetter = sound.charAt(0).toUpperCase();
    const otherLetters = sound.slice(1);
    return `${RELAX_SOUND_FOLDER}/${firstLetter}${otherLetters}${RELAX_SOUND_EXTENSION}`;
}

// Reads a sound file's length in seconds with ffprobe, which also shows the file is
// there and readable. Throws with ffprobe's own reason (the file missing, the share
// down). relaxSoundSeconds('/mnt/smb/Media/Sounds/Relaxation/Rain.mp3') -> 1802.4
async function relaxSoundSeconds(soundFile) {
    const probeArguments = [
        '-v', 'error',
        '-show_entries', 'format=duration',
        '-of', 'csv=p=0',
        soundFile
    ];
    let probeOutput = '';
    try {
        const { stdout } = await execFileAsync(FFPROBE, probeArguments, { timeout: PROCESS_TIMEOUT });
        probeOutput = stdout;
    } catch (error) {
        const probeErrors = (typeof error.stderr === 'string' ? error.stderr : '').trim();
        if (probeErrors !== '') {
            throw new Error(probeErrors);
        }
        throw new Error(error.message);
    }
    const seconds = Number.parseFloat(probeOutput);
    if (!Number.isFinite(seconds) || seconds <= 0) {
        throw new Error('no length read from the file');
    }
    return seconds;
}

// The player's audio filter: every pass of the loop fades in over its first
// RELAX_FADE_SECONDS and out over its last, so the loop's seam is silent. A sound too
// short to hold both fades plays as it is ('').
// relaxFadeFilter(1802.4) -> 'afade=in:start_time=0:duration=3,afade=out:start_time=1799.4:duration=3'
function relaxFadeFilter(soundSeconds) {
    const bothFadesSeconds = RELAX_FADE_SECONDS * 2;
    if (soundSeconds <= bothFadesSeconds) {
        return '';
    }
    const fadeOutStart = soundSeconds - RELAX_FADE_SECONDS;
    const fadeIn = `afade=in:start_time=0:duration=${RELAX_FADE_SECONDS}`;
    const fadeOut = `afade=out:start_time=${fadeOutStart.toFixed(3)}:duration=${RELAX_FADE_SECONDS}`;
    return `${fadeIn},${fadeOut}`;
}

// Starts mpv looping a sound file and answers "OK" once it has run for
// RELAX_START_SETTLE_MS, or why it did not (mpv missing, no audio device, a file it
// cannot play). The player is relaxPlaying from its start until its process has gone,
// whoever stopped it.
// await startRelaxPlayer('rain', '/mnt/smb/Media/Sounds/Relaxation/Rain.mp3', 1802.4) -> "OK"
async function startRelaxPlayer(sound, soundFile, soundSeconds) {
    const playerArguments = ['--no-config', '--no-video', '--really-quiet', '--loop-file=inf'];
    const fadeFilter = relaxFadeFilter(soundSeconds);
    if (fadeFilter !== '') {
        playerArguments.push(`--af=${fadeFilter}`);
    }
    playerArguments.push(soundFile);
    let player = null;
    try {
        player = spawn(MPV, playerArguments, { stdio: ['ignore', 'ignore', 'pipe'] });
    } catch (error) {
        return `relax: the player did not start: ${error.message}`;
    }
    const playing = {
        sound: sound,
        player: player,
        exited: null,
        errorText: '',
        stopping: false,
        ampCheck: null
    };
    // a player that could not start may have no error output to read
    if (player.stderr) {
        player.stderr.on('data', chunk => {
            const errorText = playing.errorText + chunk.toString();
            playing.errorText = errorText.slice(-RELAX_ERROR_TEXT_MAX);
        });
    }
    playing.exited = new Promise(resolve => {
        // a player that could not start gives 'error', one that ran 'close'; either
        // way it is gone
        const playerGone = (reason) => {
            clearInterval(playing.ampCheck);
            if (relaxPlaying === playing) {
                relaxPlaying = null;
            }
            resolve(reason);
        };
        player.once('error', error => playerGone(error.message));
        player.once('close', (exitCode, signal) => playerGone(`exit code ${exitCode}, signal ${signal}`));
    });
    relaxPlaying = playing;
    // the amp is checked for as long as this player runs
    playing.ampCheck = setInterval(() => checkRelaxAmp(playing), RELAX_AMP_CHECK_MS);
    // a player that stops on its own later (the share gone) is only logged; the status
    // shows it stopped
    playing.exited.then(reason => {
        if (!playing.stopping) {
            console.error(`relax: the ${sound} player stopped on its own: ${reason} ${playing.errorText.trim()}`);
        }
    });
    const startOutcome = await Promise.race([
        playing.exited.then(reason => ({ running: false, reason: reason })),
        wait(RELAX_START_SETTLE_MS).then(() => ({ running: true }))
    ]);
    if (!startOutcome.running) {
        const playerErrors = playing.errorText.trim();
        return `relax: the player stopped at once (${startOutcome.reason}) ${playerErrors}`.trim();
    }
    return RELAX_OK;
}

// Stops the sound playing and waits until its player has gone, killing one that does
// not go in RELAX_STOP_LIMIT_MS. Answers true when a sound was playing. Run it through
// queueRelaxTask(), never beside a play.
async function stopRelaxPlayer() {
    const playing = relaxPlaying;
    if (playing === null) {
        return false;
    }
    playing.stopping = true;
    playing.player.kill('SIGTERM');
    const wentInTime = await Promise.race([
        playing.exited.then(() => true),
        wait(RELAX_STOP_LIMIT_MS).then(() => false)
    ]);
    if (!wentInTime) {
        playing.player.kill('SIGKILL');
        await playing.exited;
    }
    return true;
}

// The amp check of a playing sound, every RELAX_AMP_CHECK_MS while its player runs: a
// sound still playing into an amp that says it is off (turned off at its own button or
// remote) is stopped, with the amp left alone. An amp that is on, or that does not give
// its power status (no answer, an answer that is not a status), changes nothing. It
// runs in its turn with the plays and stops, so it never stops a sound started since.
// checkRelaxAmp(relaxPlaying)
function checkRelaxAmp(playing) {
    return runRelaxTask(async () => {
        if (relaxPlaying !== playing) {
            return;
        }
        const ampPower = await powerStatus();
        if (ampPower !== AMP_POWER_OFF) {
            return;
        }
        console.log(`relax: the amp is off, stopping the ${playing.sound} sound`);
        await stopRelaxPlayer();
    });
}

// Stops the sound playing, in its turn after any play or stop under way, and leaves
// the amp alone: await stopRelax() -> true when a sound was playing
function stopRelax() {
    return queueRelaxTask(() => stopRelaxPlayer(), null);
}

// What the player does now, for the bedroom's room status: "starting~rain" while a
// play is under way, "1~rain" while a sound plays, or "0" with nothing playing
function relaxStatus() {
    if (relaxStarting !== null) {
        return `${RELAX_STARTING}~${relaxStarting.sound}`;
    }
    if (relaxPlaying !== null) {
        return `${RELAX_PLAYING}~${relaxPlaying.sound}`;
    }
    return RELAX_STOPPED;
}

//// amp ////

const optAMode = async () => await ztermCom(USB_SERIAL, AMP_INPUT_CODES['opt-a']);
const coaxMode = async () => await ztermCom(USB_SERIAL, AMP_INPUT_CODES['coaxial']);
const powerStatus = async () => await decodeComResp(USB_SERIAL, "01005");
const onLastInput = async () => await ztermCom(USB_SERIAL, "01001");

async function decodeComResp(port, cmd) {
    const ttyRaw = await ztermCom(port, cmd);
    const firstDelim = ttyRaw.indexOf('|');
    const lastDelim = ttyRaw.lastIndexOf('|');
    if (firstDelim !== -1 && lastDelim !== -1 && firstDelim !== lastDelim) {
        const ttyOut = ttyRaw.substring(firstDelim + 1, lastDelim);
        if (ttyOut.length === 1) return ttyOut;
    }
    return "invalid response: " + ttyRaw;
}

//// routes ////

// the amp's inputs: route name -> its serial code
const AMP_INPUT_CODES = {
    'opt-a': '02002',
    'opt-b': '02001',
    'coaxial': '02003',
    'aux': '02004'
};

// the amp's volume: route name -> its serial code
const AMP_VOLUME_CODES = {
    'up': '03002',
    'down': '03003',
    'mute': '03001'
};

// the bedroom hub's bed board (BedroomHubExt) commands that are one serial code
// each: route below /api/bed -> its serial code
const BED_ROUTE_CODES = {
    // strip effects
    'leds/effect/stars': '11008',
    'leds/effect/aurora': '11009',
    'leds/effect/comet': '11010',
    'leds/effect/ripples': '11011',
    // general-purpose inputs: all four, then ports #1 and #2
    'inputs': '11050',
    'inputs/1/tip': '11051',
    'inputs/1/ring': '11052',
    'inputs/2/tip': '11053',
    'inputs/2/ring': '11054',
    // general-purpose outputs, port #4: read state, high, low, toggle
    'outputs/4/tip': '11063',
    'outputs/4/tip/high': '11061',
    'outputs/4/tip/low': '11062',
    'outputs/4/tip/toggle': '11064',
    'outputs/4/ring': '11073',
    'outputs/4/ring/high': '11071',
    'outputs/4/ring/low': '11072',
    'outputs/4/ring/toggle': '11074'
};

// the ambient lights' power limit: reads the limit in use
const BED_POWER_LIMIT_READ_CODE = '11024';

// the ambient lights' power limit: this register then the percent as three digits
// sets it, "17075"
const BED_POWER_LIMIT_SET_REGISTER = '17';
const BED_POWER_LIMIT_MIN_PERCENT = 10;
const BED_POWER_LIMIT_MAX_PERCENT = 100;

// whole numbers only, with no sign, point or leading zero: "75"
const WHOLE_PERCENT_PATTERN = /^[1-9][0-9]*$/;

// Reads the ambient lights' power limit, or with a value sets it (saved in the board's
// EEPROM). Any value but a whole percent from 10 to 100 is refused and nothing is sent:
// bedPowerLimit('') -> the board's limit, "10" to "100"; bedPowerLimit('75') -> its
// "BHE: OK"; bedPowerLimit('5') -> 'power-limit: invalid value "5", use a whole percent from 10 to 100'
async function bedPowerLimit(percent) {
    if (percent === '') {
        return await ztermCom(HW_SERIAL, BED_POWER_LIMIT_READ_CODE);
    }
    const isWholeNumber = WHOLE_PERCENT_PATTERN.test(percent);
    const percentNumber = Number(percent);
    const isAtLeastMin = percentNumber >= BED_POWER_LIMIT_MIN_PERCENT;
    const isAtMostMax = percentNumber <= BED_POWER_LIMIT_MAX_PERCENT;
    const isValidPercent = isWholeNumber && isAtLeastMin && isAtMostMax;
    if (!isValidPercent) {
        return `power-limit: invalid value "${percent}", use a whole percent from ${BED_POWER_LIMIT_MIN_PERCENT} to ${BED_POWER_LIMIT_MAX_PERCENT}`;
    }
    const percentDigits = percent.padStart(3, '0');
    const setCode = `${BED_POWER_LIMIT_SET_REGISTER}${percentDigits}`;
    return await ztermCom(HW_SERIAL, setCode);
}

// Turns the amp off and stops the relax sound: "OK"
async function ampPowerOff() {
    await ztermCom(USB_SERIAL, "01002");
    await stopRelax();
    return "OK";
}

// Switches the amp to an input and answers the amp's reply.
async function selectAmpInput(input) {
    const ampReply = await ztermCom(USB_SERIAL, AMP_INPUT_CODES[input]);
    if (input !== 'coaxial') {
        await stopRelax();
    }
    return ampReply;
}

// Turns the amp off (stopping the relax sound) when it is on, or on at its last
// input when it is off: "OK"
async function ampPowerToggle() {
    if (await powerStatus() === "1") {
        await ztermCom(USB_SERIAL, "01002");
        await stopRelax();
    } else {
        await onLastInput();
    }
    return "OK";
}

// Sets the ambient lights' colour on the bedroom hub, one channel at a time:
// setBedColor('ff8800'); answers nothing
async function setBedColor(hexColor) {
    const color = hexToRgb(hexColor);
    await ztermCom(HW_SERIAL, `12${padOctet(color.red)}`);
    await ztermCom(HW_SERIAL, `13${padOctet(color.green)}`);
    await ztermCom(HW_SERIAL, `14${padOctet(color.blue)}`);
}

// Plays a relax sound in a loop, in place of the one playing, with the amp switched to
// the coaxial input (or turned on at it). The sound is the name of its file (the page
// lists them, RELAX_SOUNDS in html/core/opts.js); nothing changes when it has no readable
// file. playRelax('rain') -> "OK", or 'relax: cannot read Rain.mp3: …'
function playRelax(sound) {
    const requested = String(sound || "").trim();
    if (!requested) {
        return "relax: no sound specified";
    }
    if (!RELAX_SOUND_PATTERN.test(requested)) {
        return `relax: invalid sound name "${requested}"`;
    }
    return queueRelaxTask(async () => {
        const soundFile = relaxSoundFile(requested);
        let soundSeconds = 0;
        try {
            soundSeconds = await relaxSoundSeconds(soundFile);
        } catch (error) {
            const fileName = path.basename(soundFile);
            return `relax: cannot read ${fileName}: ${error.message}`;
        }
        if (await powerStatus() === "1") {
            await coaxMode();
        } else {
            await ztermCom(USB_SERIAL, "01003");
        }
        await stopRelaxPlayer();
        return await startRelaxPlayer(requested, soundFile, soundSeconds);
    }, { sound: requested });
}

// Stops the relax sound and puts the amp back on the first optical input; with no
// sound playing the amp is left as it is: "OK"
async function stopRelaxSound() {
    const wasPlaying = await stopRelax();
    if (wasPlaying) {
        await optAMode();
    }
    return RELAX_OK;
}

// Adds a route of this Pi; every request flashes the activity LED first:
// registerBedroomPiRoute(app, '/api/amp/power', () => powerStatus())
function registerBedroomPiRoute(app, routePath, answerRequest) {
    registerCommandRoute(app, routePath, request => {
        flashLED();
        return answerRequest(request);
    });
}

/**
 * Adds the Bedroom Pi's routes to the app, every one a GET answered as JSON:
 *   /api/amp/power                       "1" on, "0" off
 *   /api/amp/power/on · /off · /toggle · /on-last-input
 *   /api/amp/input                       the live input's code
 *   /api/amp/input/<opt-a|opt-b|coaxial|aux>   any but coaxial stops the relax sound
 *   /api/amp/volume                      the volume
 *   /api/amp/volume/<up|down|mute>       the volume after
 *   /api/bed/leds/color?value=<RRGGBB>   the ambient lights' colour, on the bedroom hub
 *   /api/bed/leds/effect/<stars|aurora|comet|ripples>   starts a strip effect
 *   /api/bed/leds/power-limit            the strip's power limit, in percent: 10 to 100
 *   /api/bed/leds/power-limit?value=<10-100>   sets it (kept in the board's EEPROM)
 *   /api/bed/inputs                      the four inputs, e.g. 1101 (1 high, 0 low)
 *   /api/bed/inputs/<1|2>/<tip|ring>     one input: 1 high, 0 low
 *   /api/bed/outputs/4/<tip|ring>        one output's state: 1 high, 0 low
 *   /api/bed/outputs/4/<tip|ring>/<high|low|toggle>   sets it
 *   /api/relax/play?sound=<sound>        plays a sound in a loop: "OK", or why not
 *   /api/relax/stop                      stops it
 *   /api/relax/status                    "1~<sound>" playing, "0" stopped,
 *                                        "starting~<sound>" while a play is under way
 *   /api/serial/hub?code=<code>          a code to the bedroom hub (/dev/ttyAMA0)
 *   /api/serial/amp?code=<code>          a code to the amp (/dev/ttyUSB0)
 * @param {object} app - the express app
 */
function registerCustomRoutes(app) {
    registerBedroomPiRoute(app, '/api/amp/power', () => powerStatus());
    registerBedroomPiRoute(app, '/api/amp/power/on', () => ztermCom(USB_SERIAL, "01004"));
    registerBedroomPiRoute(app, '/api/amp/power/off', () => ampPowerOff());
    registerBedroomPiRoute(app, '/api/amp/power/toggle', () => ampPowerToggle());
    registerBedroomPiRoute(app, '/api/amp/power/on-last-input', () => onLastInput());
    registerBedroomPiRoute(app, '/api/amp/input', () => ztermCom(USB_SERIAL, "01006"));
    Object.keys(AMP_INPUT_CODES).forEach(input => {
        registerBedroomPiRoute(app, `/api/amp/input/${input}`, () => selectAmpInput(input));
    });
    registerBedroomPiRoute(app, '/api/amp/volume', () => ztermCom(USB_SERIAL, "01007"));
    Object.entries(AMP_VOLUME_CODES).forEach(([step, code]) => {
        registerBedroomPiRoute(app, `/api/amp/volume/${step}`, () => ztermCom(USB_SERIAL, code));
    });
    registerBedroomPiRoute(app, '/api/bed/leds/color', request => setBedColor(queryText(request, 'value')));
    Object.entries(BED_ROUTE_CODES).forEach(([bedRoute, code]) => {
        registerBedroomPiRoute(app, `/api/bed/${bedRoute}`, () => ztermCom(HW_SERIAL, code));
    });
    registerBedroomPiRoute(app, '/api/bed/leds/power-limit', request => bedPowerLimit(queryText(request, 'value')));
    registerBedroomPiRoute(app, '/api/relax/play', request => playRelax(queryText(request, 'sound')));
    registerBedroomPiRoute(app, '/api/relax/stop', () => stopRelaxSound());
    registerBedroomPiRoute(app, '/api/relax/status', () => relaxStatus());
    registerBedroomPiRoute(app, '/api/serial/hub', request => ztermCom(HW_SERIAL, queryText(request, 'code')));
    registerBedroomPiRoute(app, '/api/serial/amp', request => ztermCom(USB_SERIAL, queryText(request, 'code')));
}

module.exports = { registerCustomRoutes };
