const { spawn, exec } = require('child_process');
const fsPromises = require('fs/promises');
const util = require('util');
// The effects Shuffle picks from, as opts.json lists them. The server picks
// from the same list in its own copy, so both pick from one list.
const { LED_SHUFFLE } = require('./options');

const LOCALHOST_URL = "http://127.0.0.1";
const BINARY_ROOT_PATH = "/opt/rpi";
const LED_PROXY_URL = `${LOCALHOST_URL}:7892`;
const MP4_LEDS_API_URL = `${LOCALHOST_URL}:7860`;
const EFFECTS_DIRECTORY_PATH = `${BINARY_ROOT_PATH}/effects`;
const LED_TYPE_CONFIG_FILE = `${BINARY_ROOT_PATH}/ledtype.txt`;
const DEFAULT_LED_HARDWARE_TYPE = "8x8grid";
const TERM_SIGNAL = "SIGKILL";
const execAsync = util.promisify(exec);

let inMemoryState = {
    processId: null,
    effectName: null
};

// State Mutex to prevent zombie processes during rapid requests
let isSwitchingEffect = false; 

// What the pixels are showing, answered by fc_status. Each command sets it
// rather than it being read off the running process: writecolor exits as
// soon as its colour is written, and a video plays inside mp4toleds.
//   state 'off'    -- stopped, cleared, or set to black
//         'active' -- `effect` is running
//         'paused' -- `effect` was running and its last frame is held
//         'color'  -- the solid colour `color` (RRGGBB, no '#') is set
const LED_STATE_OFF = "off";
const LED_STATE_ACTIVE = "active";
const LED_STATE_PAUSED = "paused";
const LED_STATE_COLOR = "color";
const HEX_COLOR_PATTERN = /^[0-9A-Fa-f]{6}$/;
const BLACK_HEX_COLOR = "000000";
// Effect names executeEffectProcess starts without logging: the colour
// picker sends a colour many times a second while it is dragged.
const UNLOGGED_EFFECT_NAMES = ["hex_color"];

let ledStatus = {
    state: LED_STATE_OFF,
    effect: null,
    color: null
};

function logInternalError(functionName, errorMessage, identifier) {
    console.error(`${functionName}: ${errorMessage}, ${identifier}`);
}

function recordEffectState(processId, effectName) {
    inMemoryState.processId = processId;
    inMemoryState.effectName = effectName;
}

// Sets what fc_status answers: recordLedStatus(LED_STATE_ACTIVE, "maze")
function recordLedStatus(state, effect = null, color = null) {
    ledStatus = { state, effect, color };
}

// A solid colour, or off when it is black. A value that is not RRGGBB
// leaves the status as it was.
function recordColorStatus(hexColor) {
    if (!HEX_COLOR_PATTERN.test(hexColor)) {
        return;
    }
    const upperHexColor = hexColor.toUpperCase();
    if (upperHexColor === BLACK_HEX_COLOR) {
        recordLedStatus(LED_STATE_OFF);
        return;
    }
    recordLedStatus(LED_STATE_COLOR, null, upperHexColor);
}

// The LED proxy's levels (fcproxy, or opcserver on a WS2812 Pi), each 0-255, read at
// /<name> and set with <parameter>=. The speed's middle, 128, is real speed
// (rpi/effects/opcspeed.h).
const PROXY_LEVELS = {
    brightness: { route: "brightness", parameter: "b" },
    speed: { route: "speed", parameter: "s" }
};
const PROXY_TIMEOUT = 1000; // in (ms)

// Reads one of the proxy's levels: readProxyLevel(PROXY_LEVELS.speed) -> 128, or null
// when the proxy does not answer with a level.
async function readProxyLevel(proxyLevel) {
    try {
        const proxyResponse = await fetch(`${LED_PROXY_URL}/${proxyLevel.route}`, { signal: AbortSignal.timeout(PROXY_TIMEOUT) });
        const levelText = (await proxyResponse.text()).trim();
        if (/^\d+$/.test(levelText)) {
            return Number(levelText);
        }
    } catch (proxyError) {}
    return null;
}

// Sets one of the proxy's levels: setProxyLevel(PROXY_LEVELS.speed, "64") -> "fc ok",
// or "fc error" when the proxy does not take it.
async function setProxyLevel(proxyLevel, levelText) {
    if (!/^\d+$/.test(levelText)) {
        return "fc error";
    }
    try {
        const proxyResponse = await fetch(`${LED_PROXY_URL}/set?${proxyLevel.parameter}=${levelText}`, { signal: AbortSignal.timeout(PROXY_TIMEOUT) });
        await proxyResponse.text();
        return "fc ok";
    } catch (proxyError) {
        return "fc error";
    }
}

// The status, the brightness and the speed, for the server's Pixels window:
//   { effect: "maze", state: "active", color: null, brightness: 128, speed: 128 }
//   { effect: null, state: "color", color: "FF8800", brightness: 255, speed: 40 }
// brightness and speed are null when the LED proxy does not answer with a level.
async function readLedStatus() {
    const [brightness, speed] = await Promise.all([
        readProxyLevel(PROXY_LEVELS.brightness),
        readProxyLevel(PROXY_LEVELS.speed)
    ]);
    return {
        effect: ledStatus.effect,
        state: ledStatus.state,
        color: ledStatus.color,
        brightness: brightness,
        speed: speed
    };
}

// The Control menu's levels, brightness then speed, as text: "175~128". A level the
// proxy does not answer is left empty: "~".
async function readControlLevels() {
    const [brightness, speed] = await Promise.all([
        readProxyLevel(PROXY_LEVELS.brightness),
        readProxyLevel(PROXY_LEVELS.speed)
    ]);
    const brightnessText = brightness === null ? "" : String(brightness);
    const speedText = speed === null ? "" : String(speed);
    return `${brightnessText}~${speedText}`;
}

async function forceKillOrphanedProcesses() {
    try {
        const searchResult = await execAsync(`pgrep -f ${EFFECTS_DIRECTORY_PATH}`, { encoding: 'utf-8' });
        const pidsList = searchResult.stdout.split('\n');

        for (let i = 0; i < pidsList.length; i++) {
            const trimmedPid = pidsList[i].trim();
            if (trimmedPid !== "") {
                const pidToKill = parseInt(trimmedPid, 10);
                if (!Number.isNaN(pidToKill)) {
                    try {
                        const nameResult = await execAsync(`ps -p ${pidToKill} -o comm=`, { encoding: 'utf-8' });
                        const processName = nameResult.stdout.trim();
                        const protectedProcesses = ["mp4toleds", "opcserver", "fcproxy", "fcserver"];
                        
                        if (!protectedProcesses.some(name => processName.includes(name))) {
                            process.kill(pidToKill, TERM_SIGNAL);
                        }
                    } catch (nameError) {} // Already exited
                }
            }
        }
    } catch (searchError) {}
}

async function stopActiveEffect() {
    try {
        await fetch(`${MP4_LEDS_API_URL}/api?video=stop`, { signal: AbortSignal.timeout(1000) });
    } catch (networkError) {}
    
    if (inMemoryState.processId !== null) {
        try { process.kill(inMemoryState.processId, TERM_SIGNAL); } 
        catch (pidKillError) {}
    }
    recordEffectState(null, null);
}

async function executeEffectProcess(binaryPath, binaryArguments, effectName) {
    // Spinlock: wait for any current transition to finish
    while (isSwitchingEffect) await new Promise(resolve => setTimeout(resolve, 50));
    isSwitchingEffect = true;

    try {
        await stopActiveEffect();
        const isLoggedEffect = !UNLOGGED_EFFECT_NAMES.includes(effectName);
        if (isLoggedEffect) {
            console.log(`executeEffectProcess: ${effectName}`);
        }

        const newProcess = spawn(binaryPath, binaryArguments, { stdio: 'ignore', detached: false, cwd: EFFECTS_DIRECTORY_PATH });
        
        if (newProcess.pid !== undefined) {
            recordEffectState(newProcess.pid, effectName);
        }

        newProcess.on('close', () => {
            if (inMemoryState.processId === newProcess.pid) {
                recordEffectState(null, null);
                // An effect that ended on its own, rather than being stopped
                // here, leaves its last frame held, as a pause does.
                // writecolor always ends on its own, but its status is a
                // colour, never active.
                if (ledStatus.state === LED_STATE_ACTIVE) {
                    recordLedStatus(LED_STATE_PAUSED, ledStatus.effect);
                }
            }
        });

        newProcess.on('error', (spawnError) => {
            logInternalError("executeEffectProcess", "failed to spawn binary", spawnError.message);
            recordEffectState(null, null);
        });
    } catch (spawnException) {
        logInternalError("executeEffectProcess", "exception", spawnException.message);
    } finally {
        isSwitchingEffect = false;
    }
}

async function fetchLedHardwareType() {
    try {
        return (await fsPromises.readFile(LED_TYPE_CONFIG_FILE, 'utf-8')).trim();
    } catch (readError) {
        return DEFAULT_LED_HARDWARE_TYPE;
    }
}

let isSystemInitialized = false;
let systemStartupPromise = null;

async function initializeSystemOnStartup() {
    try {
        recordEffectState(null, null);
        await forceKillOrphanedProcesses();
        const hardwareType = await fetchLedHardwareType();
        await executeEffectProcess(`${EFFECTS_DIRECTORY_PATH}/writecolor`, [hardwareType, "000000"], "startup_clear");
        recordLedStatus(LED_STATE_OFF);
        isSystemInitialized = true;
    } catch (e) {
        logInternalError("initializeSystemOnStartup", "critical failure", e.message);
    }
}

// the speed's set command, followed by _<level>: fc_speed_set_64
const SPEED_SET_MARKER = 'fc_speed_set';

// Splits a command at a marker it keeps:
// parseInputData('fc_set_120') -> { var1: 'fc_set', var2: '120' }
// parseInputData('maze')       -> { var1: 'maze', var2: '' }
function parseInputData(input, marker = 'fc_set') {
  const idx = input.indexOf(marker);
  if (idx !== -1) {
    const var1 = input.slice(0, idx + marker.length);       // includes marker
    const var2 = input.slice(idx + marker.length + 1);      // skip marker + "_"
    return { var1, var2 };
  }
  return { var1: input, var2: '' };
}

async function OPCLEDparser(baseWWW, CommandIn = "", secondaryArgument = "") {
    const parsedOut = parseInputData(CommandIn);
    const effectCommand = parsedOut.var1;

    if (!isSystemInitialized) {
        if (!systemStartupPromise) systemStartupPromise = initializeSystemOnStartup();
        await systemStartupPromise;
    }

    if (effectCommand === "") return "no effect command";
    const currentLedHardware = await fetchLedHardwareType();

    if (effectCommand === "pause") {
        await stopActiveEffect();
        await forceKillOrphanedProcesses();
        // a colour, or pixels already off, stay as they were
        if (ledStatus.state === LED_STATE_ACTIVE) {
            recordLedStatus(LED_STATE_PAUSED, ledStatus.effect);
        }
        return "paused";
    }
    if (effectCommand === "stop") {
        await executeEffectProcess(`${EFFECTS_DIRECTORY_PATH}/writecolor`, [currentLedHardware, "000000"], "stop_clear");
        await forceKillOrphanedProcesses();
        recordLedStatus(LED_STATE_OFF);
        return "stopped";
    }

    if (effectCommand === "fc_status") {
        return await readLedStatus();
    }

    // fc_leds -> "175~128" (brightness~speed); fc_set_<0-255> sets the brightness
    if (effectCommand === "fc_leds") {
        return await readControlLevels();
    }
    if (effectCommand === "fc_set") {
        return await setProxyLevel(PROXY_LEVELS.brightness, parsedOut.var2);
    }
    // fc_speed_set_<0-255> sets the effect speed, 128 real speed
    const speedCommand = parseInputData(CommandIn, SPEED_SET_MARKER);
    if (speedCommand.var1 === SPEED_SET_MARKER) {
        return await setProxyLevel(PROXY_LEVELS.speed, speedCommand.var2);
    }

    if (effectCommand === "shuffle") {
        if (LED_SHUFFLE.length === 0) {
            return "shuffle error";
        }
        const randomIndex = Math.floor(Math.random() * LED_SHUFFLE.length);
        const selectedEffect = LED_SHUFFLE[randomIndex];
        return await OPCLEDparser(baseWWW, selectedEffect, secondaryArgument);
    }

    try {
        const videoFileName = `${effectCommand}.mp4`;
        await fsPromises.access(`${EFFECTS_DIRECTORY_PATH}/videos/${videoFileName}`);
        await stopActiveEffect();
        const apiResponse = await fetch(`${MP4_LEDS_API_URL}/api?video=${videoFileName}`, { signal: AbortSignal.timeout(1000) });
        // mp4toleds loops the video until it is told otherwise
        recordLedStatus(LED_STATE_ACTIVE, effectCommand);
        return await apiResponse.text();
    } catch (e) {}

    const registeredCppEffects = ["orbits", "noise", "chase", "miami", "stripes", "spectro", "oscope", "textscroll", "maze"];
    if (registeredCppEffects.includes(effectCommand)) {
        let binaryArgs = [currentLedHardware];

        // Spectrograph
        const VERT_ZOOM   = "2"; 
        const OCTAVE_BANDS = "8";
        const MIN_FREQ    = "800";
        const MAX_FREQ    = "3500";
        const AGC_FLOOR   = "0.03";
        const SCROLL      = "1.0";
        const DB_RANGE    = "30";

        if (effectCommand === "spectro")
            binaryArgs.push(VERT_ZOOM, OCTAVE_BANDS, MIN_FREQ, MAX_FREQ, AGC_FLOOR, SCROLL, DB_RANGE);

        // Oscilloscope
        const AMP_DIV = "2";
        const FREQ_DIV = "3";
        const LINE_SMOOTH = "0.6";
        const NOISE_GATE = "10";
        if (effectCommand === "oscope") 
            binaryArgs.push(AMP_DIV, FREQ_DIV, LINE_SMOOTH, NOISE_GATE);

        // Scrolling Text        
        if (effectCommand === "textscroll") {
          const tsBase64 = secondaryArgument.replace(/-/g, "+").replace(/_/g, "/").replace(/@/g, "=");
          const tsDecodedCommands = Buffer.from(tsBase64, 'base64').toString('utf8');
          const tsCommandArray = tsDecodedCommands.split("|"); 
          const tsMessage = tsCommandArray[0];
          const tsColor = tsCommandArray[1];
          const tsFont = tsCommandArray[2];
          const tsSpeed = tsCommandArray[3]; 
          binaryArgs.push(tsMessage, tsColor, tsFont, tsSpeed);
        }

        await executeEffectProcess(`${EFFECTS_DIRECTORY_PATH}/${effectCommand}`, binaryArgs, `cpp_${effectCommand}`);
        recordLedStatus(LED_STATE_ACTIVE, effectCommand);
        return `Binary Effect: ${effectCommand}`;
    }

    if (effectCommand === "hex") {
        await executeEffectProcess(`${EFFECTS_DIRECTORY_PATH}/writecolor`, [currentLedHardware, secondaryArgument], "hex_color");
        recordColorStatus(secondaryArgument);
        return `Set Color to #: ${secondaryArgument}`;
    }

    try {
        return `invalid effect name!`;
        
    } catch (e) {
        logInternalError("OPCLEDparser", "color failed", e.message);
        return "error";
    }
}

module.exports = { OPCLEDparser };
