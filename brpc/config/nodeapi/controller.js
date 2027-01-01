//// Automate Bedroom PC API ////
// by Ben Provenzano III //
//
// The bedroom PC's own API, behind lighttpd's /api proxy, which the Automate server
// calls (www/nodeapi/bedrm.js). Every route is a GET answered as JSON:
//   /api/pc/sleep                          turns the display off and suspends the PC;
//                                          answers "entering sleepmode.\n"
//   /api/display/power                     the display's state: "1" on, "0" standby
//   /api/display/power/on · /off           turns it on, or puts it in standby; "1" · "0"
//   /api/display/brightness                its backlight level, 1-100: "60", or "0" while
//                                          it is off or does not answer. A display slow to
//                                          answer gets the level it was last known at
//   /api/display/brightness?value=<1-100>  sets its backlight alone, leaving the display
//                                          on or in standby as it is. Answers the level
//                                          sent, "60"
// A failed command answers 500 with its error, a bad brightness 400.
//
// The display is controlled in its own hardware, over the video cable (DDC/CI), by
// ddcutil. ddcutil and the suspend run through sudo, which the installer allows for
// exactly these commands (/etc/sudoers.d/www-perms), so a change to the arguments here
// needs the same change there. The display is turned on at boot and after a suspend by
// display-wake.service.

const { execFile } = require('child_process');
const os = require('os');
const util = require('util');
const express = require('express');

const execFileAsync = util.promisify(execFile);

const httpPort = 3000;
const SUDO = '/usr/bin/sudo';
const SYSTEMCTL = '/usr/bin/systemctl';
const SLEEP_ANSWER = "entering sleepmode.\n";

// ddcutil runs under timeout, as this user may not stop a program of root's itself
const DDCUTIL_COMMAND = ['/usr/bin/timeout', '10', '/usr/bin/ddcutil'];

// DDC/CI feature codes and the power feature's values
const POWER_FEATURE = 'D6';
const BRIGHTNESS_FEATURE = '10';
const POWER_ON = '1';
const POWER_STANDBY = '4';

// a brightness read answers 0 while the display is off, so the lowest backlight is 1
const BRIGHTNESS_OFF = 0;
const BRIGHTNESS_MIN = 1;
const BRIGHTNESS_MAX = 100;

// A display just turned on may ignore its first commands: for this long, its level is sent
// again and again, this far apart, until it reads back
const DISPLAY_WAKING_MS = 10000;
const WAKING_LEVEL_WAIT_MS = 1000;
// how often that wait looks for a newer job
const WAITING_JOB_CHECK_MS = 100;

// How long a brightness request waits for the display before it answers the level last
// known, or the one it is setting: the page's menu and slider wait for this answer, and
// the display now and then takes seconds
const BRIGHTNESS_ANSWER_MS = 500;
// how often a display that does not answer is asked for its brightness
const BRIGHTNESS_READ_TRIES = 2;

// How long a sleep request waits for its answer: the Automate server gives a device
// call up after 3 s, and a slow display must not make a good sleep look failed
const SLEEP_ANSWER_MS = 2000;

const app = express();

// What work answers, or lateAnswer once limitMs is over, the work then going on by itself;
// throws when the work fails in time: await answerWithin(readTheDisplay(), 600, '60')
async function answerWithin(work, limitMs, lateAnswer) {
    let answerTimer = null;
    const answerLimit = new Promise(resolve => {
        answerTimer = setTimeout(() => resolve(lateAnswer), limitMs);
    });
    try {
        return await Promise.race([work, answerLimit]);
    } finally {
        clearTimeout(answerTimer);
    }
}

//// display ////

// The newest display job, which the next one waits for, so commands reach the display one
// at a time in the order they were asked for
let lastDisplayJob = Promise.resolve();

// how many display jobs are waiting their turn
let waitingJobCount = 0;

// The level asked for last while its job waits its turn, { level, job }, or null. A power
// command asked for meanwhile clears it, so a later level gets a job of its own after it.
let waitingLevel = null;

// The display's state as last read or set: "1" on, "0" off, or null when not known (at
// start, after a sleep, and when it did not answer)
let knownPower = null;

// The backlight level last read or sent, "60", or null when not known yet
let knownLevel = null;

// The brightness read that is the newest display job, which other requests share, or null
let newestRead = null;

// When a display turned on by this API counts as awake (epoch ms), so its level is checked
// until then (setWakingLevel()); 0 once it has taken one
let wakingUntil = 0;

// Runs a display job (a function sending one or more ddcutil commands) once the jobs
// before it have ended, and answers what it answers; throws what it throws:
// await queueDisplayJob(() => runDdcutil(readArguments('D6'))) -> "VCP D6 SNC x01\n"
function queueDisplayJob(displayJob) {
    waitingJobCount += 1;
    // a read asked for after this job must not share one from before it
    newestRead = null;
    const queuedJob = lastDisplayJob.then(() => {
        waitingJobCount -= 1;
        return displayJob();
    });
    lastDisplayJob = queuedJob.catch(() => {});
    return queuedJob;
}

// Runs ddcutil at once and answers what it printed, for use inside a display job:
// await runDdcutil(['--terse', 'getvcp', 'D6']) -> "VCP D6 SNC x01\n"; throws when it fails
async function runDdcutil(ddcutilArguments) {
    const sudoArguments = [...DDCUTIL_COMMAND, ...ddcutilArguments];
    const result = await execFileAsync(SUDO, sudoArguments);
    return result.stdout;
}

// ddcutil's arguments to read one of the display's features, and to set one:
// readArguments('D6') -> ['--terse', 'getvcp', 'D6']
// setArguments('10', '60') -> ['--noverify', 'setvcp', '10', '60']
function readArguments(feature) {
    return ['--terse', 'getvcp', feature];
}
function setArguments(feature, value) {
    return ['--noverify', 'setvcp', feature, value];
}

// The display's state, inside a display job: await readPower() -> "1" on, "0" off.
// Some displays stop answering in standby, so no answer from one last known to be off
// counts as off; any other failure throws.
async function readPower() {
    let reply = '';
    try {
        reply = await runDdcutil(readArguments(POWER_FEATURE));
    } catch (error) {
        if (knownPower === "0") {
            return "0";
        }
        knownPower = null;
        throw error;
    }
    const powerMatch = reply.match(/^VCP D6 \w+ x([0-9A-F]+)/im);
    if (powerMatch === null) {
        throw new Error(`unexpected display reply: ${reply.trim()}`);
    }
    const powerValue = parseInt(powerMatch[1], 16);
    if (powerValue === Number(POWER_ON)) {
        knownPower = "1";
    } else {
        knownPower = "0";
    }
    return knownPower;
}

// Turns the display on, or puts it in standby, inside a display job. The on command skips
// ddcutil's own test of the display, which one turned off by its button may not answer.
async function sendPowerOn() {
    await runDdcutil(['--skip-ddc-checks', ...setArguments(POWER_FEATURE, POWER_ON)]);
    if (knownPower !== "1") {
        wakingUntil = Date.now() + DISPLAY_WAKING_MS;
    }
    knownPower = "1";
}
async function sendPowerOff() {
    await runDdcutil(setArguments(POWER_FEATURE, POWER_STANDBY));
    knownPower = "0";
}

// The display's state: await readDisplayPower() -> "1" on, "0" off
function readDisplayPower() {
    return queueDisplayJob(readPower);
}

// Turns the display on: await turnDisplayOn() -> "1"
async function turnDisplayOn() {
    waitingLevel = null;
    await queueDisplayJob(sendPowerOn);
    return "1";
}

// Puts the display in standby: await turnDisplayOff() -> "0"
async function turnDisplayOff() {
    waitingLevel = null;
    await queueDisplayJob(sendPowerOff);
    return "0";
}

// Thrown for a value a route cannot take, answered as 400
class BadValueError extends Error {}

// The display's backlight level, inside a display job: await readLevel() -> "60"
async function readLevel() {
    const reply = await runDdcutil(readArguments(BRIGHTNESS_FEATURE));
    // "VCP 10 C 60 100": the level, then the most it can be
    const levelMatch = reply.match(/^VCP 10 C ([0-9]+) [0-9]+/im);
    if (levelMatch === null) {
        throw new Error(`unexpected display reply: ${reply.trim()}`);
    }
    knownLevel = levelMatch[1];
    return knownLevel;
}

// A backlight level as a brightness, at least 1, as 0 means off: brightnessText('0') -> "1"
function brightnessText(level) {
    return String(Math.max(Number(level), BRIGHTNESS_MIN));
}

// The brightness as last read or asked for, without asking the display:
// rememberedBrightness() -> "60", "0" while off, or null when not known
function rememberedBrightness() {
    // a level that waits its turn does not turn the display on
    if (knownPower === "0") {
        return String(BRIGHTNESS_OFF);
    }
    if (waitingLevel !== null) {
        return waitingLevel.level;
    }
    if (knownPower === "1" && knownLevel !== null) {
        return brightnessText(knownLevel);
    }
    return null;
}

// The display's brightness from the display, inside a display job: "60", or "0" while it
// is off. Asks again when the display does not answer, unless another job is waiting, and
// throws when it never does.
async function askBrightness() {
    let lastError = null;
    for (let tryNumber = 1; tryNumber <= BRIGHTNESS_READ_TRIES; tryNumber += 1) {
        if (tryNumber > 1 && waitingJobCount > 0) {
            break;
        }
        try {
            const power = await readPower();
            if (power === "0") {
                return String(BRIGHTNESS_OFF);
            }
            return brightnessText(await readLevel());
        } catch (error) {
            lastError = error;
        }
    }
    throw lastError;
}

// The display's brightness: await readBrightness() -> "60", or "0" while it is off. A
// display that is slow, or fails to answer, gets the brightness remembered; the read goes
// on, so the next request has its answer. With none remembered the read is waited for, and
// "0" answered when the display never does.
async function readBrightness() {
    const remembered = rememberedBrightness();
    // a display still waking misreads, and a read would end the tries to set its level
    if (remembered !== null && Date.now() < wakingUntil) {
        return remembered;
    }
    if (newestRead === null) {
        newestRead = queueDisplayJob(askBrightness);
        const startedRead = newestRead;
        const forgetRead = () => {
            if (newestRead === startedRead) {
                newestRead = null;
            }
        };
        startedRead.then(forgetRead, forgetRead);
    }
    const displayAnswer = newestRead.catch(error => {
        console.error(`display brightness not read: ${error.message}`);
        if (remembered !== null) {
            return remembered;
        }
        return String(BRIGHTNESS_OFF);
    });
    if (remembered === null) {
        return await displayAnswer;
    }
    return await answerWithin(displayAnswer, BRIGHTNESS_ANSWER_MS, remembered);
}

// Waits between a waking display's tries, ending early once another job is waiting
async function waitForWakingDisplay() {
    const waitEnd = Date.now() + WAKING_LEVEL_WAIT_MS;
    while (Date.now() < waitEnd && waitingJobCount === 0) {
        await new Promise(resolve => setTimeout(resolve, WAITING_JOB_CHECK_MS));
    }
}

// Sets the backlight of a display still waking, inside a display job: sends the level until
// it reads back, another job is waiting, or the display counts as awake.
// await setWakingLevel('60')
async function setWakingLevel(level) {
    while (Date.now() < wakingUntil) {
        try {
            await runDdcutil(setArguments(BRIGHTNESS_FEATURE, level));
            await waitForWakingDisplay();
            if (waitingJobCount > 0) {
                return;
            }
            const shownLevel = await readLevel();
            if (shownLevel === level) {
                wakingUntil = 0;
            }
        } catch (error) {
            // a display still waking may not answer yet
            await waitForWakingDisplay();
            if (waitingJobCount > 0) {
                return;
            }
        }
    }
}

// Brings the display's backlight to a level, inside a display job, leaving the display on
// or in standby as it is (turnDisplayOn() and turnDisplayOff() change that).
// await applyLevel('60')
async function applyLevel(level) {
    knownLevel = level;
    if (Date.now() < wakingUntil) {
        await setWakingLevel(level);
        return;
    }
    await runDdcutil(setArguments(BRIGHTNESS_FEATURE, level));
}

// Sets the display's brightness from a query value, which turns the display neither on nor
// off: await setBrightness('60') -> "60"; throws a BadValueError unless it is a whole
// number from 1 to 100, so 0 is refused. To be quick, it answers the level sent without
// reading it back, though a display may stop at a lower one (in its eco mode);
// readBrightness() gives the real level. A slow or waking display is not waited for past
// BRIGHTNESS_ANSWER_MS, and is still brought to the level. A slider sends levels faster
// than the display takes them, so a level asked for while one waits its turn replaces it,
// and the display goes straight to the newest.
async function setBrightness(value) {
    const isWholeNumber = typeof value === 'string' && /^[0-9]{1,3}$/.test(value);
    let isBacklightLevel = false;
    if (isWholeNumber) {
        const askedLevel = Number(value);
        isBacklightLevel = askedLevel >= BRIGHTNESS_MIN && askedLevel <= BRIGHTNESS_MAX;
    }
    if (!isBacklightLevel) {
        const levelRange = `${BRIGHTNESS_MIN} to ${BRIGHTNESS_MAX}`;
        throw new BadValueError(`value must be a whole number from ${levelRange}`);
    }
    // as a number and back, so '060' is sent as '60'
    const level = String(Number(value));
    if (waitingLevel === null) {
        const newLevel = { level: level, job: null };
        waitingLevel = newLevel;
        newLevel.job = queueDisplayJob(() => {
            if (waitingLevel === newLevel) {
                waitingLevel = null;
            }
            return applyLevel(newLevel.level);
        });
    } else {
        waitingLevel.level = level;
    }
    const levelAnswer = waitingLevel.job.then(() => level);
    return await answerWithin(levelAnswer, BRIGHTNESS_ANSWER_MS, level);
}

//// sleep ////

// The sleep under way, shared by every request that arrives during it, or null
let sleepInProgress = null;

// Turns the display off, then suspends the PC. A display that cannot be turned off is
// only logged and the PC still sleeps; when the suspend fails, the display is turned on
// again and the failure thrown.
async function suspendPc() {
    try {
        await turnDisplayOff();
    } catch (error) {
        console.error(`display not turned off before sleep: ${error.message}`);
    }
    try {
        await execFileAsync(SUDO, [SYSTEMCTL, 'suspend']);
        // display-wake.service turns it on when the PC wakes
        knownPower = null;
    } catch (error) {
        console.error(`suspend failed: ${error.message}`);
        turnDisplayOn().catch(displayError => {
            console.error(`display not turned on after a failed sleep: ${displayError.message}`);
        });
        throw error;
    }
}

// Starts a sleep, or joins the one under way, and answers once systemctl has taken the
// request or SLEEP_ANSWER_MS is over: await requestSleep() -> "entering sleepmode.\n";
// throws when systemctl fails within that time (a later failure is only logged)
async function requestSleep() {
    if (sleepInProgress === null) {
        sleepInProgress = suspendPc().finally(() => {
            sleepInProgress = null;
        });
    }
    const sleepAnswer = sleepInProgress.then(() => SLEEP_ANSWER);
    return await answerWithin(sleepAnswer, SLEEP_ANSWER_MS, SLEEP_ANSWER);
}

//// routes ////

// The reason a command failed: what it printed (ddcutil gives some of its errors on
// stdout), or else the error's message
function failureText(error) {
    for (const output of [error.stderr, error.stdout]) {
        if (typeof output === 'string' && output.trim() !== '') {
            return output.trim();
        }
    }
    return error.message;
}

// Adds a display route, answering what answerRequest gives, a bad value as 400
// and any other failure as 500:
// registerDisplayRoute('/api/display/power', readDisplayPower)
function registerDisplayRoute(routePath, answerRequest) {
    app.get(routePath, async (request, response) => {
        try {
            const answer = await answerRequest(request);
            response.status(200).json(answer);
        } catch (error) {
            if (error instanceof BadValueError) {
                return response.status(400).json(error.message);
            }
            response.status(500).json(`command returned an error: ${failureText(error)}`);
        }
    });
}

app.get('/api/pc/sleep', async (request, response) => {
    try {
        const answer = await requestSleep();
        response.status(200).json(answer);
    } catch (error) {
        let stderr = '';
        if (typeof error.stderr === 'string') {
            stderr = error.stderr;
        }
        response.status(500).json(`command returned an error: ${stderr} ${SLEEP_ANSWER}`);
    }
});

registerDisplayRoute('/api/display/power', readDisplayPower);
registerDisplayRoute('/api/display/power/on', turnDisplayOn);
registerDisplayRoute('/api/display/power/off', turnDisplayOff);

registerDisplayRoute('/api/display/brightness', request => {
    if (request.query.value === undefined) {
        return readBrightness();
    }
    return setBrightness(request.query.value);
});

app.listen(httpPort, '127.0.0.1', () => {
    console.log(`${os.hostname()} Automate API running on port ${httpPort}`);
});
