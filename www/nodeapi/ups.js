//// Automate REST API - UPS window ////
//
// The UPS window's route, GET /api/ups/status. Each request has the Proxmox host's
// ups-status.sh write a new status (apcupsd's readings, as apcaccess prints them) into
// the RAM disk's store/upsstatus.txt, by a trigger file, and answers it once written,
// requests made meanwhile sharing it.
// See www/CLAUDE.md, *Route answers*, and README.md, *UPS window status*.

const path = require('path');
const { singleFlight, parseStatusRows } = require('./utilities');
const { STORE_DIR, requestHostStatus, registerStatusRoute } = require('./ramdisk');

//// settings ////

const ROUTE = '/api/ups';
const STATUS_FILE = path.join(STORE_DIR, 'upsstatus.txt');
const STATUS_COMMAND = 'ups_status';
// how long a status request waits for the host, and how often it looks meanwhile:
// apcaccess answers at once, and is given up on by the host after 10 s
const STATUS_WAIT_MS = 15000;
const STATUS_CHECK_MS = 150;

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

// The status file's rows as { updated, error, ups } (see the top).
function parseStatus(statusText) {
    const reading = { updated: null, error: null, fieldsByName: new Map() };
    parseStatusRows(statusText, reading, STATUS_ROW_READERS);
    const status = { updated: reading.updated, error: reading.error, ups: null };
    if (status.error === null) {
        status.ups = parseUps(reading.fieldsByName);
    }
    return status;
}

// upsstatus.txt's rows, each read into the reading parseStatus() builds the status
// from (parseStatusRows()): { updated, error, fieldsByName: apcaccess' fields by name }
const STATUS_ROW_READERS = {
    UPDATED: (reading, fields) => {
        if (fields.length < 2) {
            return;
        }
        const updated = Number(fields[1]);
        if (!Number.isNaN(updated)) {
            reading.updated = updated;
        }
    },
    ERROR: (reading, fields) => {
        reading.error = fields.slice(1).join(' ');
    },
    FIELD: (reading, fields) => {
        if (fields.length < 3) {
            return;
        }
        const fieldName = fields[1];
        const fieldValue = fields.slice(2).join(' ');
        reading.fieldsByName.set(fieldName, fieldValue);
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
    what: "the UPS's status"
}));

//// routes ////

function registerUpsRoutes(app) {
    registerStatusRoute(app, `${ROUTE}/status`, currentStatus, 'UPS status failed');
}

module.exports = { registerUpsRoutes };
