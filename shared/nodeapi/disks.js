//// Automate REST API - Disks window ////
//
// The Disks window's route. Everything comes from the Proxmox host's
// pve/config/apiscripts/disk-status.sh, started as every server command is: an empty trigger file
// ram/disks_status.txt that the host's file-monitor claims and runs. It writes back into
// the same RAM disk:
//   diskstatus.save.txt   the pools, their devices, the datasets, the ext4 file systems,
//                         each drive's SMART data and the datastore's snapshots (its rows
//                         are listed at the top of disk-status.sh)
//   disklog.save.txt      the command's errors, appended
//
// Mounted with one line in server.js:
//   const { registerDiskRoutes } = require('./disks');
//   registerDiskRoutes(app);
//
// GET /api/disks/status
//   Asks the host for a new status (disks_status) and answers it once written, so every
//   answer is read now; requests made while one is awaited share it.
//   -> { updated, pools, datasets, filesystems, disks, snapshots }
//      updated   the host's epoch ms, when it began reading
//      pools     [{ name, health, size, alloc, free, frag, cap, errors,
//                   scan: { kind, state, time, errors, percent },
//                   devices: [{ depth, name, state, read, write, cksum, note, disk }] }]
//                sizes in bytes; scan.kind scrub, resilver or none; scan.state
//                finished, running, paused, canceled or none; scan.time epoch ms (when
//                it ended, or began while it runs); devices in zpool status' order, depth
//                1 under the pool, disk the whole disk's kernel name (sda) or null
//      datasets  [{ name, type, used, avail, refer, usedBySnapshots, mountpoint,
//                   compressRatio }]
//      filesystems [{ mount, source, type, size, used, avail, disk }]
//      disks     [{ key, disk, power, serial, model, firmware, capacity, rotation, smart,
//                   temp, hours, powerCycles, reallocated, pending, uncorrectable, crc,
//                   loadCycles, wearUsed, errorCount, lastTest, attributes }]
//                one per drive the host lists: key its /dev/disk/by-id name; power
//                active, standby or missing; rotation 0 for an SSD; smart PASSED,
//                FAILED or null; a count the drive does not report null; lastTest
//                { type, passed, hours, status } or null; attributes
//                [{ id, name, value, worst, thresh, raw, failed }]
//      snapshots { dataset, keep: { hourly: 24, ... }, list: [{ name, created, used,
//                  refer }] }   list oldest first, created in epoch ms
//   500 when the host has not written it within STATUS_WAIT_MS

const path = require('path');
const { RAM_DIR, numberOrNull, textOrNull, requestHostStatus } = require('./ramdisk');

//// settings ////

const ROUTE = '/api/disks';
const STATUS_FILE = path.join(RAM_DIR, 'diskstatus.save.txt');
const STATUS_COMMAND = 'disks_status';
// how long a status request waits for the host, and how often it looks meanwhile: the
// host reads every drive's SMART data at once, each given up to 20 s, and may first wait
// for another status being written
const STATUS_WAIT_MS = 60000;
const STATUS_CHECK_MS = 250;

// the status request awaited now, which later requests share; null while none is
let statusRequest = null;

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

// A DISK row's fields -> the drive, without its attributes yet.
// ['DISK', 'ata-WDC_WD40EFZX-68AWUN0_WD-WX32D52LE3EX', 'sde', 'active', 'WD-WX32D52LE3EX',
//  'WDC WD40EFZX-68AWUN0', '81.00A81', '4000787030016', '5400', 'PASSED', '39', '38920',
//  '96', '8', '0', '0', '0', '2311', '', '2', 'Short offline', '1', '38836',
//  'Completed without error'] -> { key, disk: 'sde', power: 'active', ..., reallocated: 8,
//  wearUsed: null, errorCount: 2, lastTest: { type: 'Short offline', passed: true,
//  hours: 38836, status: 'Completed without error' }, attributes: [] }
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

// diskstatus.save.txt text -> the status (see the route at the top). Rows that name a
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
    statusText.split('\n').forEach(row => {
        const fields = row.trim().split('|');
        const rowType = fields[0];
        if (rowType === 'UPDATED') {
            status.updated = numberField(fields, 1);
        }
        if (rowType === 'POOL' && fields.length >= 14) {
            status.pools.push(parsePool(fields));
        }
        if (rowType === 'DEVICE' && fields.length >= 10) {
            const pool = status.pools.find(statusPool => statusPool.name === fields[1]);
            if (pool) {
                pool.devices.push(parseDevice(fields));
            }
        }
        if (rowType === 'DATASET' && fields.length >= 9) {
            status.datasets.push(parseDataset(fields));
        }
        if (rowType === 'FS' && fields.length >= 8) {
            status.filesystems.push(parseFilesystem(fields));
        }
        if (rowType === 'DISK' && fields.length >= 24) {
            status.disks.push(parseDisk(fields));
        }
        if (rowType === 'ATTR' && fields.length >= 9) {
            const disk = status.disks.find(statusDisk => statusDisk.key === fields[1]);
            if (disk) {
                disk.attributes.push(parseAttribute(fields));
            }
        }
        if (rowType === 'SNAPSET') {
            status.snapshots.dataset = textField(fields, 1);
        }
        if (rowType === 'SNAPKEEP' && fields.length >= 3) {
            status.snapshots.keep[fields[1]] = numberField(fields, 2);
        }
        if (rowType === 'SNAP' && fields.length >= 5) {
            status.snapshots.list.push(parseSnapshot(fields));
        }
    });
    return status;
}

//// status ////

// A new status from the host, shared by every request made while one is awaited.
function currentStatus() {
    if (statusRequest === null) {
        statusRequest = requestHostStatus({
            command: STATUS_COMMAND,
            statusFile: STATUS_FILE,
            parse: parseStatus,
            waitMs: STATUS_WAIT_MS,
            checkMs: STATUS_CHECK_MS,
            what: "the disks' status"
        }).finally(() => {
            statusRequest = null;
        });
    }
    return statusRequest;
}

//// routes ////

function registerDiskRoutes(app) {
    app.get(`${ROUTE}/status`, async (req, res) => {
        try {
            res.set('Cache-Control', 'no-store');
            res.json(await currentStatus());
        } catch (error) {
            res.status(500).json(`Disk status failed: ${error.message}`);
        }
    });
}

module.exports = { registerDiskRoutes };
