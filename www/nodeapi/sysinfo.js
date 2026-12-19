// About window: GET /api/sysinfo answers the system details of the device the API
// runs on (the automate server, or the Pi serving its own page) as one JSON object:
// its operating system, kernel, CPU and how busy it is, load, memory and uptime.
// Read anew on every request; requests made while one is read share it, as the CPU's
// use is measured over CPU_SAMPLE_MS.
//
// { hostname: 'automate', arch: 'x64', kernel: '6.14.11-4-pve', uptime: 1051200,
//   os: { name: 'Debian GNU/Linux', version: '13', codename: 'trixie',
//         pretty: 'Debian GNU/Linux 13 (trixie)' },
//   cpu: { model: 'Intel(R) Core(TM) i7-8700 CPU @ 3.20GHz', cores: 2, percent: 12 },
//   load: [0.42, 0.38, 0.31], memory: { total: 2147483648, used: 641728512 } }

const os = require('os');
const fsPromises = require('fs/promises');

const ROUTE = '/api/sysinfo';
// how long the CPU's use is measured over
const CPU_SAMPLE_MS = 500;
// the distribution's name and version, as KEY="value" lines
const OS_RELEASE_FILE = '/etc/os-release';
// MemTotal and MemAvailable in kB; in an LXC, the container's own (lxcfs)
const MEMINFO_FILE = '/proc/meminfo';
const MEMINFO_UNIT_BYTES = 1024;
// The CPU's 'model name' lines (x86, 32-bit ARM). Read when node names no model, as in
// an LXC, where lxcfs serves the container its own /proc/stat and /proc/cpuinfo and
// node's os.cpus() leaves the model empty.
const CPUINFO_FILE = '/proc/cpuinfo';
const CPUINFO_MODEL_PATTERN = /^model name\s*:\s*(.+)$/m;
// The board's name on a Pi ('Raspberry Pi 4 Model B Rev 1.4'), named in place of the CPU
// when the kernel gives the CPU no model name, as on an ARM board.
const BOARD_MODEL_FILE = '/proc/device-tree/model';
const UNKNOWN_CPU_MODELS = ['', 'unknown'];
const PERCENT_SCALE = 100;

// the read in progress, shared by every request that arrives while it runs
let runningRead = null;

/**
 * A file's text, or '' when it cannot be read.
 * readTextFile('/etc/os-release') -> 'PRETTY_NAME="Debian GNU/Linux 13 (trixie)"\n...'
 */
async function readTextFile(filePath) {
    try {
        return await fsPromises.readFile(filePath, 'utf8');
    } catch (err) {
        return '';
    }
}

/**
 * The distribution from os-release's KEY=value lines, quotes taken off; a missing
 * field is ''.
 * parseOsRelease('NAME="Debian GNU/Linux"\nVERSION_ID="13"') ->
 *   { name: 'Debian GNU/Linux', version: '13', codename: '', pretty: '' }
 */
function parseOsRelease(text) {
    const fields = {};
    for (const line of text.split('\n')) {
        const equalsAt = line.indexOf('=');
        if (equalsAt < 1) {
            continue;
        }
        const key = line.slice(0, equalsAt).trim();
        const rawValue = line.slice(equalsAt + 1).trim();
        fields[key] = rawValue.replace(/^["']|["']$/g, '');
    }
    return {
        name: fields.NAME || '',
        version: fields.VERSION_ID || '',
        codename: fields.VERSION_CODENAME || '',
        pretty: fields.PRETTY_NAME || ''
    };
}

/**
 * The memory in bytes: { total, used }, used being what is not available. Read from
 * /proc/meminfo, falling back to node's own figures when it has no MemAvailable.
 */
async function readMemory() {
    const text = await readTextFile(MEMINFO_FILE);
    const totalMatch = text.match(/^MemTotal:\s+(\d+)/m);
    const availableMatch = text.match(/^MemAvailable:\s+(\d+)/m);
    if (totalMatch && availableMatch) {
        const totalBytes = Number(totalMatch[1]) * MEMINFO_UNIT_BYTES;
        const availableBytes = Number(availableMatch[1]) * MEMINFO_UNIT_BYTES;
        const usedBytes = totalBytes - availableBytes;
        return { total: totalBytes, used: usedBytes };
    }
    const totalBytes = os.totalmem();
    const usedBytes = totalBytes - os.freemem();
    return { total: totalBytes, used: usedBytes };
}

/**
 * Every core's time added up, in ms since boot: { idle, total }.
 */
function cpuTimes() {
    let idleTime = 0;
    let totalTime = 0;
    for (const cpu of os.cpus()) {
        const times = cpu.times;
        idleTime += times.idle;
        totalTime += times.user + times.nice + times.sys + times.idle + times.irq;
    }
    return { idle: idleTime, total: totalTime };
}

/**
 * How busy the CPU was over CPU_SAMPLE_MS, as a whole percent of every core: 12.
 */
async function sampleCpuPercent() {
    const startTimes = cpuTimes();
    await new Promise(resolve => setTimeout(resolve, CPU_SAMPLE_MS));
    const endTimes = cpuTimes();
    const totalDelta = endTimes.total - startTimes.total;
    const idleDelta = endTimes.idle - startTimes.idle;
    if (totalDelta <= 0) {
        return 0;
    }
    const busyDelta = totalDelta - idleDelta;
    const busyFraction = busyDelta / totalDelta;
    return Math.round(busyFraction * PERCENT_SCALE);
}

/**
 * Whether a model name names a CPU: false for '' and 'unknown'.
 */
function isKnownModel(model) {
    const lowerModel = model.toLowerCase();
    return !UNKNOWN_CPU_MODELS.includes(lowerModel);
}

/**
 * The first 'model name' in /proc/cpuinfo, or '' when it has none (an arm64 Pi).
 * cpuinfoModel() -> 'Intel(R) Core(TM) i7-8700 CPU @ 3.20GHz'
 */
async function cpuinfoModel() {
    const text = await readTextFile(CPUINFO_FILE);
    const modelMatch = text.match(CPUINFO_MODEL_PATTERN);
    if (!modelMatch) {
        return '';
    }
    return modelMatch[1].trim();
}

/**
 * The CPU's model as node names it, else as /proc/cpuinfo names it (in an LXC), else
 * the board's name.
 * cpuModel() -> 'Intel(R) Core(TM) i7-8700 CPU @ 3.20GHz', or on a Pi
 * 'Raspberry Pi 4 Model B Rev 1.4'
 */
async function cpuModel() {
    const cpus = os.cpus();
    let model = '';
    if (cpus.length > 0) {
        model = cpus[0].model.trim();
    }
    if (isKnownModel(model)) {
        return model;
    }
    const cpuinfoName = await cpuinfoModel();
    if (isKnownModel(cpuinfoName)) {
        return cpuinfoName;
    }
    // the device tree's strings end in a NUL
    const boardText = await readTextFile(BOARD_MODEL_FILE);
    return boardText.replace(/\0/g, '').trim();
}

/**
 * Reads every detail at once, the CPU's use taking CPU_SAMPLE_MS.
 */
async function readSystemInfo() {
    const [osReleaseText, memory, model, cpuPercent] = await Promise.all([
        readTextFile(OS_RELEASE_FILE),
        readMemory(),
        cpuModel(),
        sampleCpuPercent()
    ]);
    return {
        hostname: os.hostname(),
        arch: os.arch(),
        kernel: os.release(),
        uptime: Math.floor(os.uptime()),
        os: parseOsRelease(osReleaseText),
        cpu: { model: model, cores: os.cpus().length, percent: cpuPercent },
        load: os.loadavg(),
        memory: memory
    };
}

/**
 * Adds GET /api/sysinfo to the app.
 */
function registerSysinfoRoutes(app) {
    app.get(ROUTE, async (req, res) => {
        try {
            if (!runningRead) {
                runningRead = readSystemInfo().finally(() => {
                    runningRead = null;
                });
            }
            const systemInfo = await runningRead;
            res.status(200).json(systemInfo);
        } catch (err) {
            res.status(500).json(`system info failed: ${err.message}`);
        }
    });
}

module.exports = { registerSysinfoRoutes };
