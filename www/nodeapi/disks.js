//// Automate REST API - Disks window ////
//
// The Disks window's route, GET /api/disks/status. Each request has the Proxmox host's
// disk-status.sh write a new status into the RAM disk's store/diskstatus.txt, by a
// trigger file, and answers it once written, requests made meanwhile sharing it.
// See www/CLAUDE.md, *Route answers*, and README.md, *Disks window status*.

const path = require('path');
const { singleFlight, numberOrNull, textOrNull, parseStatusRows,
    readUpdatedRow } = require('./utilities');
const { STORE_DIR, requestHostStatus, registerStatusRoute } = require('./ramdisk');

//// settings ////

const ROUTE = '/api/disks';
const STATUS_FILE = path.join(STORE_DIR, 'diskstatus.txt');
const STATUS_COMMAND = 'disks_status';
// how long a status request waits for the host, and how often it looks meanwhile: the
// host reads every drive's SMART data at once, each given up to 20 s, and may first wait
// for another status being written
const STATUS_WAIT_MS = 60000;
const STATUS_CHECK_MS = 250;

//// parsing ////

// a status field as a number, or null when empty or not a number
function numberField(fields, index) {
    return numberOrNull(fields[index]);
}

// a status field as text, or null when empty
function textField(fields, index) {
    return textOrNull(fields[index]);
}

// seconds since the epoch as milliseconds, or null: '1762630954' -> 1762630954000
function msOrNull(field) {
    const seconds = numberOrNull(field);
    if (seconds === null) {
        return null;
    }
    return seconds * 1000;
}

// A POOL row's fields -> the pool, without its devices yet.
// ['POOL', 'tank', 'ONLINE', '3985729650688', ..., 'scrub', 'finished', '1762630954',
//  '0', '', 'No known data errors'] -> { name: 'tank', health: 'ONLINE', ...,
//  scan: { kind: 'scrub', state: 'finished', time: 1762630954000, errors: 0,
//  percent: null }, devices: [] }
function parsePool(fields) {
    return {
        name: fields[1],
        health: fields[2],
        size: numberField(fields, 3),
        alloc: numberField(fields, 4),
        free: numberField(fields, 5),
        frag: numberField(fields, 6),
        cap: numberField(fields, 7),
        scan: {
            kind: fields[8] || 'none',
            state: fields[9] || 'none',
            time: msOrNull(fields[10]),
            errors: numberField(fields, 11),
            percent: numberField(fields, 12)
        },
        errors: textField(fields, 13),
        devices: []
    };
}

// A DEVICE row's fields -> the device (its pool is fields[1]).
// ['DEVICE', 'tank', '2', '/dev/disk/by-id/ata-WDC_...-part1', 'ONLINE', '0', '0', '0',
//  '', 'sde'] -> { depth: 2, name: '/dev/disk/by-id/ata-WDC_...-part1', state: 'ONLINE',
//  read: '0', write: '0', cksum: '0', note: null, disk: 'sde' }
// The counts stay text, as zpool status writes a large one short (1.2K).
function parseDevice(fields) {
    return {
        depth: numberField(fields, 2),
        name: fields[3],
        state: textField(fields, 4),
        read: textField(fields, 5),
        write: textField(fields, 6),
        cksum: textField(fields, 7),
        note: textField(fields, 8),
        disk: textField(fields, 9)
    };
}

// A DATASET row's fields -> the dataset.
function parseDataset(fields) {
    return {
        name: fields[1],
        type: fields[2],
        used: numberField(fields, 3),
        avail: numberField(fields, 4),
        refer: numberField(fields, 5),
        usedBySnapshots: numberField(fields, 6),
        mountpoint: textField(fields, 7),
        compressRatio: numberField(fields, 8)
    };
}

// An FS row's fields -> the file system.
function parseFilesystem(fields) {
    return {
        mount: fields[1],
        source: fields[2],
        type: fields[3],
        size: numberField(fields, 4),
        used: numberField(fields, 5),
        avail: numberField(fields, 6),
        disk: textField(fields, 7)
    };
}

// A DISK row's fields -> the drive, without its attributes yet. A count the drive does
// not give is null, and so is lastTest for a drive with no self-test logged.
// ['DISK', 'ata-WDC_...', 'sde', 'active', ...] -> { key, disk: 'sde', power: 'active', ... }
function parseDisk(fields) {
    let lastTest = null;
    const testType = textField(fields, 20);
    if (testType !== null) {
        let testPassed = null;
        if (fields[21] === '1') {
            testPassed = true;
        }
        if (fields[21] === '0') {
            testPassed = false;
        }
        lastTest = {
            type: testType,
            passed: testPassed,
            hours: numberField(fields, 22),
            status: textField(fields, 23)
        };
    }
    let smart = null;
    if (fields[9] === 'PASSED' || fields[9] === 'FAILED') {
        smart = fields[9];
    }
    return {
        key: fields[1],
        disk: textField(fields, 2),
        power: fields[3] || 'missing',
        serial: textField(fields, 4),
        model: textField(fields, 5),
        firmware: textField(fields, 6),
        capacity: numberField(fields, 7),
        rotation: numberField(fields, 8),
        smart: smart,
        temp: numberField(fields, 10),
        hours: numberField(fields, 11),
        powerCycles: numberField(fields, 12),
        reallocated: numberField(fields, 13),
        pending: numberField(fields, 14),
        uncorrectable: numberField(fields, 15),
        crc: numberField(fields, 16),
        loadCycles: numberField(fields, 17),
        wearUsed: numberField(fields, 18),
        errorCount: numberField(fields, 19),
        lastTest: lastTest,
        attributes: []
    };
}

// An ATTR row's fields -> the attribute (its drive's key is fields[1]).
// ['ATTR', 'ata-...', '5', 'Reallocated_Sector_Ct', '199', '199', '140', '8', '']
// -> { id: 5, name: 'Reallocated_Sector_Ct', value: 199, worst: 199, thresh: 140,
//      raw: '8', failed: null }
function parseAttribute(fields) {
    return {
        id: numberField(fields, 2),
        name: fields[3],
        value: numberField(fields, 4),
        worst: numberField(fields, 5),
        thresh: numberField(fields, 6),
        raw: textField(fields, 7),
        failed: textField(fields, 8)
    };
}

// A SNAP row's fields -> the snapshot.
// ['SNAP', 'zfs-auto-snap_hourly-2026-12-12-1417', '1797103020', '2843596081',
//  '2579054232492'] -> { name, created: 1797103020000, used: 2843596081, refer: ... }
function parseSnapshot(fields) {
    return {
        name: fields[1],
        created: msOrNull(fields[2]),
        used: numberField(fields, 3),
        refer: numberField(fields, 4)
    };
}

// diskstatus.txt text -> the status (see the route at the top). Rows that name a
// pool or drive the status has not listed yet are dropped.
function parseStatus(statusText) {
    const status = {
        updated: null,
        pools: [],
        datasets: [],
        filesystems: [],
        disks: [],
        snapshots: { dataset: null, keep: {}, list: [] }
    };
    return parseStatusRows(statusText, status, STATUS_ROW_READERS);
}

// diskstatus.txt's rows, each read into the status (parseStatusRows()); a row with
// fewer fields than its kind has is left out.
const STATUS_ROW_READERS = {
    UPDATED: readUpdatedRow,
    POOL: (status, fields) => {
        if (fields.length >= 14) {
            status.pools.push(parsePool(fields));
        }
    },
    DEVICE: (status, fields) => {
        if (fields.length < 10) {
            return;
        }
        const pool = status.pools.find(statusPool => statusPool.name === fields[1]);
        if (pool) {
            pool.devices.push(parseDevice(fields));
        }
    },
    DATASET: (status, fields) => {
        if (fields.length >= 9) {
            status.datasets.push(parseDataset(fields));
        }
    },
    FS: (status, fields) => {
        if (fields.length >= 8) {
            status.filesystems.push(parseFilesystem(fields));
        }
    },
    DISK: (status, fields) => {
        if (fields.length >= 24) {
            status.disks.push(parseDisk(fields));
        }
    },
    ATTR: (status, fields) => {
        if (fields.length < 9) {
            return;
        }
        const disk = status.disks.find(statusDisk => statusDisk.key === fields[1]);
        if (disk) {
            disk.attributes.push(parseAttribute(fields));
        }
    },
    SNAPSET: (status, fields) => {
        status.snapshots.dataset = textField(fields, 1);
    },
    SNAPKEEP: (status, fields) => {
        if (fields.length >= 3) {
            status.snapshots.keep[fields[1]] = numberField(fields, 2);
        }
    },
    SNAP: (status, fields) => {
        if (fields.length >= 5) {
            status.snapshots.list.push(parseSnapshot(fields));
        }
    }
};

//// status ////

// a new status from the host, shared by every request made while one is awaited
const currentStatus = singleFlight(() => requestHostStatus({
    command: STATUS_COMMAND,
    statusFile: STATUS_FILE,
    parse: parseStatus,
    waitMs: STATUS_WAIT_MS,
    checkMs: STATUS_CHECK_MS,
    what: "the disks' status"
}));

//// routes ////

function registerDiskRoutes(app) {
    registerStatusRoute(app, `${ROUTE}/status`, currentStatus, 'Disk status failed');
}

module.exports = { registerDiskRoutes };
