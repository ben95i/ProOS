//// Automate REST API - VMs window ////
//
// The VMs window's routes. Everything about the guests comes from Proxmox, through the
// host's pve/config/vm-control.sh, which lists only the guests its exposedGuests names
// and refuses any other, so a guest not in the status cannot be reached from here. The
// script is started as every server command is: an empty trigger file ram/<command>.txt
// that the host's file-monitor claims and runs. The host writes back into the same RAM
// disk:
//   vmstatus.save.txt     every exposed guest's state (its rows are listed at the top of
//                         vm-control.sh), written by vm_status
//   vmjob-<id>.save.txt   each guest's last job, read by vm_status into the same rows
//   vmlog.save.txt        every job's lines, appended
// None of it touches another command's output file.
//
// Mounted with one line in server.js:
//   const { registerVmRoutes } = require('./vms');
//   registerVmRoutes(app);
//
// GET  /api/vms/status
//   Asks the host for a new status (vm_status) and answers it once written, so every
//   answer is Proxmox's state now; requests made while one is awaited share it.
//   -> { updated, guests: [{ id, type, name, status, rebootOnly, check, answered, uptime,
//        cpus, pveLock, job }] }
//      updated: the host's epoch ms, when it began reading the guests; type qemu or lxc;
//      status running, stopped, paused; check how the host tells the guest is up, ssh
//      (its SSH server on port 22) or ping (pingTestOnlyGuests in vm-control.sh);
//      answered true, false, or null while not running; uptime in s; pveLock Proxmox's
//      own lock (backup...) or null; job the guest's last job or null: { action, phase,
//      outcome, started, phaseSince, running } (see vm-control.sh), outcome null while
//      it runs
//   500 when the host has not written it within STATUS_WAIT_MS
// POST /api/vms/<action>/<id>
//   start, shutdown, reboot or stop (a force stop) guest <id>: its host command
//   vm_<action>_<id>, checked against a new status first, as the host checks it too.
//   An action asked for here counts as the guest's job until the host's job has begun
//   (queuedJobs), so a second one asked for meanwhile, from any page, is refused rather
//   than sent to the host, which would refuse it without a word.
//   -> { result: 'started', action, id, requested }  requested: epoch ms, which the
//                                                     job's started will not precede
//      { result: 'refused', reason }                  the reason, as a sentence

const fsPromises = require('fs/promises');
const path = require('path');
const { param, validationResult } = require('express-validator');

//// settings ////

const ROUTE = '/api/vms';
// the host's RAM disk, bind-mounted into the automate LXC
const RAM_DIR = '/var/www/html/ram';
const STATUS_FILE = path.join(RAM_DIR, 'vmstatus.save.txt');
const STATUS_COMMAND = 'vm_status';
// how long a status request waits for the host, and how often it looks meanwhile
const STATUS_WAIT_MS = 10000;
const STATUS_CHECK_MS = 150;
// how long an action sent to the host counts as the guest's job before its job has begun
// (the page gives up on it then too)
const QUEUED_WAIT_MS = 20000;

// Each action: the state the guest must be in, and whether a reboot-only guest
// (rebootOnlyGuests in vm-control.sh, its status policy reboot) refuses it.
const VM_ACTIONS = {
    start:    { needs: 'stopped', fullOnly: true },
    shutdown: { needs: 'running', fullOnly: true },
    reboot:   { needs: 'running', fullOnly: false },
    stop:     { needs: 'running', fullOnly: true }
};

// the status request awaited now, which later requests share; null while none is
let statusRequest = null;
// the actions sent to the host whose job has not begun yet, by guest id:
// 105 -> { action: 'start', requested: 1765200000000 }
const queuedJobs = new Map();

//// host files ////

// A file's text, or null when it does not exist.
async function readTextOrNull(filePath) {
    try {
        return await fsPromises.readFile(filePath, 'utf8');
    } catch (error) {
        if (error.code === 'ENOENT') {
            return null;
        }
        throw error;
    }
}

// a status field as a number, or null when empty: '3600' -> 3600
function numberOrNull(field) {
    if (field === undefined || field === '') {
        return null;
    }
    const fieldNumber = Number(field);
    if (Number.isNaN(fieldNumber)) {
        return null;
    }
    return fieldNumber;
}

// a status field as text, or null when empty
function textOrNull(field) {
    if (field === undefined || field === '') {
        return null;
    }
    return field;
}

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

// vmstatus.save.txt text -> { updated, guests } (the rows are listed in vm-control.sh)
// "UPDATED|1765200000000\nGUEST|100|qemu|router|running|reboot|ping|1|3600|2||||||0"
// -> { updated: 1765200000000, guests: [{ id: 100, type: 'qemu', name: 'router',
//      status: 'running', rebootOnly: true, check: 'ping', answered: true, uptime: 3600,
//      cpus: 2, pveLock: null, job: null }] }
function parseStatus(statusText) {
    const status = { updated: null, guests: [] };
    statusText.split('\n').forEach(row => {
        const fields = row.trim().split('|');
        if (fields[0] === 'UPDATED') {
            status.updated = numberOrNull(fields[1]);
        }
        if (fields[0] === 'GUEST' && fields.length >= 12) {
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
                check: fields[6],
                answered: answered,
                uptime: numberOrNull(fields[8]),
                cpus: numberOrNull(fields[9]),
                pveLock: textOrNull(fields[10]),
                job: parseJob(fields.slice(11))
            });
        }
    });
    return status;
}

// Drops the empty trigger file the host's file-monitor runs: ram/vm_status.txt
async function triggerCommand(command) {
    await fsPromises.writeFile(path.join(RAM_DIR, `${command}.txt`), '');
}

// waits ms milliseconds
function wait(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

// Asks the host for a new status and answers it once written (its UPDATED at or after
// the request, so read after it), or throws after STATUS_WAIT_MS. The queued actions the
// status shows begun are dropped (settleQueuedJobs()).
async function requestStatus() {
    const requested = Date.now();
    await triggerCommand(STATUS_COMMAND);
    const waitEnd = requested + STATUS_WAIT_MS;
    while (Date.now() < waitEnd) {
        await wait(STATUS_CHECK_MS);
        const statusText = await readTextOrNull(STATUS_FILE);
        if (statusText !== null) {
            const status = parseStatus(statusText);
            if (status.updated !== null && status.updated >= requested) {
                settleQueuedJobs(status);
                return status;
            }
        }
    }
    throw new Error(`the Proxmox host did not write the guests' status within ${STATUS_WAIT_MS / 1000} s`);
}

// A new status (see requestStatus()), shared by every request made while one is awaited.
function currentStatus() {
    if (statusRequest === null) {
        statusRequest = requestStatus().finally(() => {
            statusRequest = null;
        });
    }
    return statusRequest;
}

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
        await triggerCommand(`vm_${action}_${guestId}`);
    } catch (error) {
        queuedJobs.delete(guestId);
        throw error;
    }
    return { result: 'started', action: action, id: guestId, requested: requested };
}

//// routes ////

// answers the validation errors, or null when the request is good
function badRequest(req, res) {
    const errs = validationResult(req);
    if (errs.isEmpty()) {
        return null;
    }
    return res.status(400).json({ errors: errs.array() });
}

function registerVmRoutes(app) {
    app.get(`${ROUTE}/status`, async (req, res) => {
        try {
            res.set('Cache-Control', 'no-store');
            res.json(await currentStatus());
        } catch (error) {
            res.status(500).json(`VM status failed: ${error.message}`);
        }
    });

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
