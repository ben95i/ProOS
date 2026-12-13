//// Automate REST API - UPS window ////
//
// The UPS window's route. Everything comes from the Proxmox host's
// pve/config/ups-status.sh, started as every server command is: an empty trigger file
// ram/ups_status.txt that the host's file-monitor claims and runs. It writes back into
// the same RAM disk:
//   upsstatus.save.txt    apcupsd's readings of the APC UPS, as apcaccess prints them
//                         (its rows are listed at the top of ups-status.sh)
//   upslog.save.txt       the command's errors, appended
//
// Mounted with one line in server.js:
//   const { registerUpsRoutes } = require('./ups');
//   registerUpsRoutes(app);
//
// GET /api/ups/status
//   Asks the host for a new status (ups_status) and answers it once written, so every
//   answer is read now; requests made while one is awaited share it.
//   -> { updated, error, fields, ups }
//      updated   the host's epoch ms, when it began reading
//      error     why apcaccess gave no reading, or null
//      fields    [[name, value]] every line apcaccess printed, in its order, as printed
//                ([['LINEV', '120.9 Volts'], ...]); empty with an error
//      ups       { name, model, flags, lineV, outputV, lineFreq, load, charge, timeLeft,
//                  battV, nomBattV, nomPower, loTrans, hiTrans, minCharge, minTime,
//                  transfers, lastTransfer, onBattery, totalOnBattery, battDate,
//                  selfTest, serial, firmware, started }
//                flags STATUS' words (['ONLINE'], ['ONBATT', 'LOWBATT']); voltages in V,
//                lineFreq in Hz, load, charge and minCharge in %, timeLeft and minTime in
//                minutes, nomPower in W, onBattery (this time) and totalOnBattery in
//                seconds; battDate and started epoch ms; a reading the UPS does not
//                give null. null with an error
//   500 when the host has not written it within STATUS_WAIT_MS

const path = require('path');
const { RAM_DIR, requestHostStatus } = require('./ramdisk');

//// settings ////

const ROUTE = '/api/ups';
const STATUS_FILE = path.join(RAM_DIR, 'upsstatus.save.txt');
const STATUS_COMMAND = 'ups_status';
// how long a status request waits for the host, and how often it looks meanwhile:
// apcaccess answers at once, and is given up on by the host after 10 s
const STATUS_WAIT_MS = 15000;
const STATUS_CHECK_MS = 150;

// the status request awaited now, which later requests share; null while none is
let statusRequest = null;

//// parsing ////

// A reading's number, its unit dropped, or null: '120.9 Volts' -> 120.9, 'N/A' -> null
function readingNumber(fields, name) {
    const value = fields.get(name);
    if (value === undefined) {
        return null;
    }
    const numberMatch = value.match(/^-?\d+(\.\d+)?/);
    if (numberMatch === null) {
        return null;
    }
    return Number(numberMatch[0]);
}

// a reading's text, or null when missing or N/A
function readingText(fields, name) {
    const value = fields.get(name);
    if (value === undefined || value === '' || value === 'N/A') {
        return null;
    }
    return value;
}

// A reading in seconds, from apcaccess' Seconds or Minutes: '194 Seconds' -> 194,
// '81.0 Minutes' -> 4860
function readingSeconds(fields, name) {
    const value = readingNumber(fields, name);
    if (value === null) {
        return null;
    }
    const text = fields.get(name);
    if (/Minutes/i.test(text)) {
        return value * 60;
    }
    return value;
}

// apcaccess' date as epoch ms, or null: '2026-12-06 10:57:28 -0500' -> its ms
function dateTimeMs(text) {
    if (text === null) {
        return null;
    }
    const dateMatch = text.match(/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) ([+-]\d{2})(\d{2})$/);
    if (dateMatch === null) {
        return null;
    }
    const isoText = `${dateMatch[1]}T${dateMatch[2]}${dateMatch[3]}:${dateMatch[4]}`;
    const dateMs = Date.parse(isoText);
    if (Number.isNaN(dateMs)) {
        return null;
    }
    return dateMs;
}

// The battery's date as epoch ms, or null. The UPS gives mm/dd/yy (APC's
// Smart protocol), or apcupsd yyyy-mm-dd: '02/08/24' -> Feb 8 2024
function batteryDateMs(text) {
    if (text === null) {
        return null;
    }
    let year = null;
    let month = null;
    let day = null;
    const usMatch = text.match(/^(\d{2})\/(\d{2})\/(\d{2,4})$/);
    const isoMatch = text.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (usMatch !== null) {
        month = Number(usMatch[1]);
        day = Number(usMatch[2]);
        year = Number(usMatch[3]);
        if (year < 100) {
            year = 2000 - -year;
        }
    }
    if (isoMatch !== null) {
        year = Number(isoMatch[1]);
        month = Number(isoMatch[2]);
        day = Number(isoMatch[3]);
    }
    if (year === null) {
        return null;
    }
    const monthIndex = month - 1;
    return new Date(year, monthIndex, day).getTime();
}

// The readings the window shows, from apcaccess' fields by name (see the top).
function parseUps(fields) {
    let flags = [];
    const statusText = readingText(fields, 'STATUS');
    if (statusText !== null) {
        flags = statusText.split(/\s+/).filter(word => word !== '');
    }
    return {
        name: readingText(fields, 'UPSNAME'),
        model: readingText(fields, 'MODEL'),
        flags: flags,
        lineV: readingNumber(fields, 'LINEV'),
        outputV: readingNumber(fields, 'OUTPUTV'),
        lineFreq: readingNumber(fields, 'LINEFREQ'),
        load: readingNumber(fields, 'LOADPCT'),
        charge: readingNumber(fields, 'BCHARGE'),
        timeLeft: readingNumber(fields, 'TIMELEFT'),
        battV: readingNumber(fields, 'BATTV'),
        nomBattV: readingNumber(fields, 'NOMBATTV'),
        nomPower: readingNumber(fields, 'NOMPOWER'),
        loTrans: readingNumber(fields, 'LOTRANS'),
        hiTrans: readingNumber(fields, 'HITRANS'),
        minCharge: readingNumber(fields, 'MBATTCHG'),
        minTime: readingNumber(fields, 'MINTIMEL'),
        transfers: readingNumber(fields, 'NUMXFERS'),
        lastTransfer: readingText(fields, 'LASTXFER'),
        onBattery: readingSeconds(fields, 'TONBATT'),
        totalOnBattery: readingSeconds(fields, 'CUMONBATT'),
        battDate: batteryDateMs(readingText(fields, 'BATTDATE')),
        selfTest: readingText(fields, 'SELFTEST'),
        serial: readingText(fields, 'SERIALNO'),
        firmware: readingText(fields, 'FIRMWARE'),
        started: dateTimeMs(readingText(fields, 'STARTTIME'))
    };
}

// The status file's rows as { updated, error, fields, ups } (see the top).
function parseStatus(statusText) {
    const status = { updated: null, error: null, fields: [], ups: null };
    const fieldsByName = new Map();
    statusText.split('\n').forEach(line => {
        const fields = line.split('|');
        const rowType = fields[0];
        if (rowType === 'UPDATED' && fields.length >= 2) {
            const updated = Number(fields[1]);
            if (!Number.isNaN(updated)) {
                status.updated = updated;
            }
        }
        if (rowType === 'ERROR') {
            status.error = fields.slice(1).join(' ');
        }
        if (rowType === 'FIELD' && fields.length >= 3) {
            const fieldName = fields[1];
            const fieldValue = fields.slice(2).join(' ');
            status.fields.push([fieldName, fieldValue]);
            fieldsByName.set(fieldName, fieldValue);
        }
    });
    if (status.error === null) {
        status.ups = parseUps(fieldsByName);
    }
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
            what: "the UPS's status"
        }).finally(() => {
            statusRequest = null;
        });
    }
    return statusRequest;
}

//// routes ////

function registerUpsRoutes(app) {
    app.get(`${ROUTE}/status`, async (req, res) => {
        try {
            res.set('Cache-Control', 'no-store');
            res.json(await currentStatus());
        } catch (error) {
            res.status(500).json(`UPS status failed: ${error.message}`);
        }
    });
}

module.exports = { registerUpsRoutes };
