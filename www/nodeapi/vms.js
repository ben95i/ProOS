//// Automate REST API - VMs window ////
//
// The VMs window's routes, GET /api/vms/status and POST /api/vms/<action>/<id>. The
// status is written anew by the Proxmox host's vm-control.sh for each request, and it
// lists only the guests in the script's guest lists, so no other can be reached from
// here. An action is checked against a new status first, and counts as the guest's job
// until the host's job has begun (queuedJobs), as the host would refuse a second one
// without a word. See www/CLAUDE.md, *Route answers*, and README.md, *VMs window jobs*.

const path = require('path');
const { param } = require('express-validator');
const { badRequest, singleFlight, numberOrNull, textOrNull, parseStatusRows,
    readUpdatedRow } = require('./utilities');
const { STORE_DIR, startHostAction, requestHostStatus,
    registerStatusRoute } = require('./ramdisk');

//// settings ////

const ROUTE = '/api/vms';
const STATUS_FILE = path.join(STORE_DIR, 'vmstatus.txt');
const STATUS_COMMAND = 'vm_status';
// how long a status request waits for the host, and how often it looks meanwhile
const STATUS_WAIT_MS = 10000;
const STATUS_CHECK_MS = 150;
// how long an action sent to the host counts as the guest's job before its job has begun
// (the page gives up on it then too)
const QUEUED_WAIT_MS = 20000;

// Each action: the state the guest must be in, and whether a reboot-only guest
// (rebootOnlyGuests in vm-control.sh, its status policy reboot) refuses it. A view-only
// guest (viewOnlyGuests, policy view) refuses every action.
const VM_ACTIONS = {
    start:    { needs: 'stopped', fullOnly: true },
    shutdown: { needs: 'running', fullOnly: true },
    reboot:   { needs: 'running', fullOnly: false },
    stop:     { needs: 'running', fullOnly: true }
};

// the actions sent to the host whose job has not begun yet, by guest id:
// 105 -> { action: 'start', requested: 1765200000000 }
const queuedJobs = new Map();

//// host files ////

// A GUEST row's job fields -> the job, or null without one.
// ['start', 'booting', '', '1765200000000', '1765200004000', '1']
// -> { action: 'start', phase: 'booting', outcome: null, started: 1765200000000,
//      phaseSince: 1765200004000, running: true }
function parseJob(jobFields) {
    const [action, phase, outcome, started, phaseSince, running] = jobFields;
    if (!action) {
        return null;
    }
    return {
        action: action,
        phase: textOrNull(phase),
        outcome: textOrNull(outcome),
        started: numberOrNull(started),
        phaseSince: numberOrNull(phaseSince),
        running: running === '1'
    };
}

// vmstatus.txt text -> { updated, guests } (the rows are listed in vm-control.sh)
// "UPDATED|1765200000000\nGUEST|100|qemu|router|running|reboot|ping|1|3600|2||||||0"
// -> { updated: 1765200000000, guests: [{ id: 100, type: 'qemu', name: 'router',
//      status: 'running', rebootOnly: true, viewOnly: false, check: 'ping', answered: true,
//      uptime: 3600, cpus: 2, pveLock: null, job: null }] }
function parseStatus(statusText) {
    const status = { updated: null, guests: [] };
    return parseStatusRows(statusText, status, STATUS_ROW_READERS);
}

// vmstatus.txt's rows, each read into the status (parseStatusRows())
const STATUS_ROW_READERS = {
    UPDATED: readUpdatedRow,
    GUEST: (status, fields) => {
        if (fields.length < 12) {
            return;
        }
        let answered = null;
        if (fields[7] === '1') {
            answered = true;
        }
        if (fields[7] === '0') {
            answered = false;
        }
        status.guests.push({
            id: numberOrNull(fields[1]),
            type: fields[2],
            name: fields[3],
            status: fields[4],
            rebootOnly: fields[5] === 'reboot',
            viewOnly: fields[5] === 'view',
            check: fields[6],
            answered: answered,
            uptime: numberOrNull(fields[8]),
            cpus: numberOrNull(fields[9]),
            pveLock: textOrNull(fields[10]),
            job: parseJob(fields.slice(11))
        });
    }
};

// Asks the host for a new status and answers it once written (its UPDATED at or after
// the request, so read after it), or throws after STATUS_WAIT_MS. The queued actions the
// status shows begun are dropped (settleQueuedJobs()).
async function requestStatus() {
    const status = await requestHostStatus({
        command: STATUS_COMMAND,
        statusFile: STATUS_FILE,
        parse: parseStatus,
        waitMs: STATUS_WAIT_MS,
        checkMs: STATUS_CHECK_MS,
        what: "the guests' status"
    });
    settleQueuedJobs(status);
    return status;
}

// a new status (see requestStatus()), shared by every request made while one is awaited
const currentStatus = singleFlight(requestStatus);

//// actions ////

// Drops each queued action (queuedJobs) whose job the status shows begun (started at or
// after it was asked for), whose guest has gone, or that has waited QUEUED_WAIT_MS.
function settleQueuedJobs(status) {
    const now = Date.now();
    queuedJobs.forEach((queued, guestId) => {
        const guest = status.guests.find(statusGuest => statusGuest.id === guestId);
        const queuedMs = now - queued.requested;
        if (!guest || queuedMs > QUEUED_WAIT_MS) {
            queuedJobs.delete(guestId);
            return;
        }
        const job = guest.job;
        const jobBegun = job !== null && job.started !== null && job.started >= queued.requested;
        if (jobBegun) {
            queuedJobs.delete(guestId);
        }
    });
}

// The action sent to the host for a guest whose job has not begun yet, or null.
function queuedJob(guestId) {
    const queued = queuedJobs.get(guestId);
    if (!queued) {
        return null;
    }
    const queuedMs = Date.now() - queued.requested;
    if (queuedMs > QUEUED_WAIT_MS) {
        queuedJobs.delete(guestId);
        return null;
    }
    return queued;
}

// The reason an action is refused for a guest, as a sentence, or null when it can run.
// refusalReason({ name: 'router', rebootOnly: true, ... }, 'shutdown')
// -> 'router can only be rebooted.'
function refusalReason(guest, action) {
    const actionSpec = VM_ACTIONS[action];
    if (guest.viewOnly) {
        return `${guest.name} is view only.`;
    }
    if (actionSpec.fullOnly && guest.rebootOnly) {
        return `${guest.name} can only be rebooted.`;
    }
    if (guest.job !== null && guest.job.running) {
        return `${guest.name} is still busy (${guest.job.action}).`;
    }
    if (guest.pveLock !== null) {
        return `${guest.name} is locked by Proxmox (${guest.pveLock}).`;
    }
    if (guest.status !== actionSpec.needs) {
        return `${guest.name} is ${guest.status}.`;
    }
    return null;
}

// Starts an action on a guest (see the route at the top). Everything from the status
// check to queuing the action runs without a wait, so of two requests for one guest
// answered by the same status, the second finds the first queued.
async function startAction(action, guestId) {
    const status = await currentStatus();
    const guest = status.guests.find(statusGuest => statusGuest.id === guestId);
    if (!guest) {
        return { result: 'refused', reason: `Guest ${guestId} is not exposed to the website.` };
    }
    const queued = queuedJob(guestId);
    if (queued !== null) {
        return { result: 'refused', reason: `${guest.name} is still busy (${queued.action}).` };
    }
    const reason = refusalReason(guest, action);
    if (reason !== null) {
        return { result: 'refused', reason: reason };
    }
    const requested = Date.now();
    queuedJobs.set(guestId, { action: action, requested: requested });
    try {
        return await startHostAction(`vm_${action}_${guestId}`, { action: action, id: guestId }, requested);
    } catch (error) {
        queuedJobs.delete(guestId);
        throw error;
    }
}

//// routes ////

function registerVmRoutes(app) {
    registerStatusRoute(app, `${ROUTE}/status`, currentStatus, 'VM status failed');

    app.post(`${ROUTE}/:action/:id`, [
        param('action').isIn(Object.keys(VM_ACTIONS)),
        param('id').isInt({ min: 1, max: 999999999 })
    ], async (req, res) => {
        try {
            if (badRequest(req, res)) return;
            const guestId = Number(req.params.id);
            res.json(await startAction(req.params.action, guestId));
        } catch (error) {
            res.status(500).json(`VM ${req.params.action} failed: ${error.message}`);
        }
    });
}

module.exports = { registerVmRoutes };
