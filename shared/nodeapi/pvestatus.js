//// Automate REST API - Status window ////
//
// The Status window's route. Everything comes from the Proxmox host's
// pve/config/apiscripts/pve-status.sh, started as every server command is: an empty trigger file
// ram/pve_status.txt that the host's file-monitor claims and runs. It writes back into
// the same RAM disk:
//   pvestatus.save.txt    the host's state (its rows are listed at the top of
//                         pve-status.sh)
//   pvelog.save.txt       the command's errors, appended
//
// Mounted with one line in server.js:
//   const { registerPveStatusRoutes } = require('./pvestatus');
//   registerPveStatusRoutes(app);
//
// GET /api/pve/status
//   Asks the host for a new status (pve_status) and answers it once written, so every
//   answer is read now; requests made while one is awaited share it.
//   -> { updated, host, load, cpu, temps, fans, memory, network, processes, packages }
//      updated    the host's epoch ms, when it began reading
//      host       { name, version, kernel, uptime, booted }: uptime in seconds, booted
//                 epoch ms
//      load       [1 min, 5 min, 15 min]
//      cpu        { model, cores, threads, mhz, maxMhz, busy, user, system, iowait },
//                 its use in % over half a second
//      temps      [{ chip, label, value, high, crit }] in °C, high and crit null when the
//                 chip gives none; a reading no sensor could give (an unwired input's
//                 -128) is left out
//      fans       [{ label, name, rpm, max }], rpm null when the sensor has no such fan
//      memory     { total, available, free, cache, used, arc, swapTotal, swapUsed } in
//                 bytes, used being what is not available, arc the ZFS ARC (part of used)
//      network    { bond: { name, mode, hash }, links: [{ name, up, speed, duplex,
//                 failures }], address: { iface, cidr }, gateway, publicIp,
//                 traffic: { iface, received, sent, errors, dropped } }, speed in Mb/s,
//                 received and sent in bytes
//      processes  { cpu: [...], memory: [...] }, the busiest by CPU and by memory, each
//                 { pid, cpu, memory, user, command, guestId, guestName }: cpu in % of
//                 one thread (null in the memory list), memory resident bytes, the guest
//                 null for the host's own
//      packages   [{ name, version }]
//   A part the host could not read is null (an empty list for a list).
//   500 when the host has not written it within STATUS_WAIT_MS

const path = require('path');
const { RAM_DIR, requestHostStatus, numberOrNull, textOrNull } = require('./ramdisk');

//// settings ////

const ROUTE = '/api/pve';
const STATUS_FILE = path.join(RAM_DIR, 'pvestatus.save.txt');
const STATUS_COMMAND = 'pve_status';
// how long a status request waits for the host, and how often it looks meanwhile: the
// host reads for about a second, and gives the public address up after 3 s
const STATUS_WAIT_MS = 15000;
const STATUS_CHECK_MS = 150;
// the temperatures a sensor can really read, in °C; outside them an input is unwired
const TEMP_LOWEST = -40;
const TEMP_HIGHEST = 150;
const BYTES_PER_KB = 1024;

// the status request awaited now, which later requests share; null while none is
let statusRequest = null;

//// parsing ////

// a size in kB as bytes, or null: '65637280' -> 67212574720
function kbAsBytes(field) {
    const kilobytes = numberOrNull(field);
    if (kilobytes === null) {
        return null;
    }
    return kilobytes * BYTES_PER_KB;
}

// The memory row's fields as bytes, used being what is not available, and the swap in
// use: MEM|<total>|<available>|<free>|<cache>|<swap total>|<swap free>|<arc bytes>
function parseMemory(fields) {
    const total = kbAsBytes(fields[1]);
    const available = kbAsBytes(fields[2]);
    const swapTotal = kbAsBytes(fields[5]);
    const swapFree = kbAsBytes(fields[6]);
    let used = null;
    if (total !== null && available !== null) {
        used = total - available;
    }
    let swapUsed = null;
    if (swapTotal !== null && swapFree !== null) {
        swapUsed = swapTotal - swapFree;
    }
    return {
        total: total,
        available: available,
        free: kbAsBytes(fields[3]),
        cache: kbAsBytes(fields[4]),
        used: used,
        arc: numberOrNull(fields[7]),
        swapTotal: swapTotal,
        swapUsed: swapUsed
    };
}

// a PROC row's process: PROC|cpu|2211|12.3|4299160|root|kvm|105|xana
function parseProcess(fields) {
    return {
        pid: numberOrNull(fields[2]),
        cpu: numberOrNull(fields[3]),
        memory: kbAsBytes(fields[4]),
        user: textOrNull(fields[5]),
        command: textOrNull(fields[6]),
        guestId: numberOrNull(fields[7]),
        guestName: textOrNull(fields[8])
    };
}

// One row of the status file into the status (see the top for the rows).
function parseRow(status, fields) {
    switch (fields[0]) {
        case 'UPDATED':
            status.updated = numberOrNull(fields[1]);
            break;
        case 'HOST':
            status.host = {
                name: textOrNull(fields[1]),
                version: textOrNull(fields[2]),
                kernel: textOrNull(fields[3]),
                uptime: numberOrNull(fields[4]),
                booted: numberOrNull(fields[5])
            };
            break;
        case 'LOAD':
            status.load = [numberOrNull(fields[1]), numberOrNull(fields[2]), numberOrNull(fields[3])];
            break;
        case 'CPU':
            status.cpu = {
                model: textOrNull(fields[1]),
                cores: numberOrNull(fields[2]),
                threads: numberOrNull(fields[3]),
                mhz: numberOrNull(fields[4]),
                maxMhz: numberOrNull(fields[5]),
                busy: numberOrNull(fields[6]),
                user: numberOrNull(fields[7]),
                system: numberOrNull(fields[8]),
                iowait: numberOrNull(fields[9])
            };
            break;
        case 'TEMP': {
            const value = numberOrNull(fields[3]);
            if (value !== null && value >= TEMP_LOWEST && value <= TEMP_HIGHEST) {
                status.temps.push({
                    chip: textOrNull(fields[1]),
                    label: textOrNull(fields[2]),
                    value: value,
                    high: numberOrNull(fields[4]),
                    crit: numberOrNull(fields[5])
                });
            }
            break;
        }
        case 'FAN':
            status.fans.push({
                label: textOrNull(fields[1]),
                name: textOrNull(fields[2]),
                rpm: numberOrNull(fields[3]),
                max: numberOrNull(fields[4])
            });
            break;
        case 'MEM':
            status.memory = parseMemory(fields);
            break;
        case 'BOND':
            status.network.bond = { name: textOrNull(fields[1]), mode: textOrNull(fields[2]), hash: textOrNull(fields[3]) };
            break;
        case 'LINK':
            status.network.links.push({
                name: textOrNull(fields[1]),
                up: fields[2] === 'up',
                speed: numberOrNull(fields[3]),
                duplex: textOrNull(fields[4]),
                failures: numberOrNull(fields[5])
            });
            break;
        case 'ADDR':
            status.network.address = { iface: textOrNull(fields[1]), cidr: textOrNull(fields[2]) };
            break;
        case 'GATEWAY':
            status.network.gateway = textOrNull(fields[1]);
            break;
        case 'PUBLIC':
            status.network.publicIp = textOrNull(fields[1]);
            break;
        case 'TRAFFIC':
            status.network.traffic = {
                iface: textOrNull(fields[1]),
                received: numberOrNull(fields[2]),
                sent: numberOrNull(fields[3]),
                errors: numberOrNull(fields[4]),
                dropped: numberOrNull(fields[5])
            };
            break;
        case 'PROC':
            if (fields[1] === 'cpu' || fields[1] === 'memory') {
                status.processes[fields[1]].push(parseProcess(fields));
            }
            break;
        case 'PKG':
            status.packages.push({ name: textOrNull(fields[1]), version: textOrNull(fields[2]) });
            break;
    }
}

// The status file's rows as the route's answer (see the top).
function parseStatus(statusText) {
    const status = {
        updated: null,
        host: null,
        load: null,
        cpu: null,
        temps: [],
        fans: [],
        memory: null,
        network: { bond: null, links: [], address: null, gateway: null, publicIp: null, traffic: null },
        processes: { cpu: [], memory: [] },
        packages: []
    };
    statusText.split('\n').forEach(line => {
        if (line !== '') {
            parseRow(status, line.split('|'));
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
            what: "the host's status"
        }).finally(() => {
            statusRequest = null;
        });
    }
    return statusRequest;
}

//// routes ////

function registerPveStatusRoutes(app) {
    app.get(`${ROUTE}/status`, async (req, res) => {
        try {
            res.set('Cache-Control', 'no-store');
            res.json(await currentStatus());
        } catch (error) {
            res.status(500).json(`Host status failed: ${error.message}`);
        }
    });
}

module.exports = { registerPveStatusRoutes };
