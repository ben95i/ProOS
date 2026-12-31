// Automate - backup wizard (Server > Options > Backup), titled Server Backup: a line of
// stages over a gauge showing where the backup stands (Locked, Ready, the running job's
// phase, the last job's result) over a progress bar of the whole process, each in a
// grey-edged box as the thermostat's read-out. For external drives the stages are Type,
// Attach drive(s), Unlock drives, Back-up and Eject drives; for VMs/LXCs, which need no
// drives, Type, VMs backup and LXCs backup.
// Every backup runs as a job on the host (pve tank-backup.sh) through the API's
// /api/backup routes (nodeapi/backup.js); BackupFlow reads the pools' status and the job's
// log (when the window opens, after an action, on Refresh, and every second only while
// the host is busy) and works out the stage the window draws. The drives are looked for
// only when asked, with Attach drive(s)' check button. The window shows one run of the
// process at a time: a job's result stays on it until RESULT_KEEP_MS after the job ended,
// until the check button is pressed, until another backup type is picked, or until a check
// finds every drive of an external drive job unplugged, and then the window starts over at
// 0% (clearResult()). Loaded on demand by server.js; App.backupWizard while open. A job goes
// on when the window closes, and a window opened later picks it up from its log.

import { makeElement, sizeText, onDemandModule } from '../core/utils.js';
import { apiURL, requestJSON } from '../core/api.js';
import { promptWindow, onButtons, gridButtonTemplate, closeButtonTemplate,
  textBoxTemplate, showSpinner, windowTitleTemplate, setWindowTitle,
  spinnerIds } from '../core/buttons.js';
import { removeDropdowns } from '../core/dropdowns.js';
import { reportError, reportException, showPopup } from '../core/error.js';
import ToggleSwitch from '../core/switch.js';

// the Disks window, opened as an unlocked drive's details (openDriveDetail())
const loadDriveDetail = onDemandModule(() => import('./disks.js'), 'the drive details');

//// settings ////

const BACKUP_ROUTE = 'api/backup';
// how often the status and log are read while the host is busy (a job runs or holds its
// lock, a job asked for has not begun, or a drive scan is awaited); idle, nothing is read
// until an action or Refresh
const BUSY_POLL_MS = 1000;
// a job the host has not begun this long after it was asked for never started
const JOB_START_WAIT_MS = 20000;
// a drive rescan that has not landed by then is given up on
const RESCAN_WAIT_MS = 15000;
// the drives' state a job writes after letting go of its lock, given up on after this
const SETTLE_WAIT_MS = 15000;
// a job's result stays on the window this long after the job ended; then the window starts
// over, and a drive found connected before then has to be checked for again
const RESULT_KEEP_MS = 5 * 60 * 1000;
// the most log lines a job model keeps
const MAX_JOB_LINES = 3000;

// the jobs' names on screen: tank-backup.sh's job -> its title
const BACKUP_JOB_TITLES = {
  attach: 'Unlock drives',
  standard: 'Standard backup',
  checksum: 'Checksum backup',
  vms: 'VMs/LXCs backup',
  detach: 'Eject drives'
};
// the phases' names on screen
const BACKUP_PHASE_TITLES = {
  attach: 'Unlocking',
  backup: 'Backing up',
  record: 'Recording dates',
  detach: 'Ejecting',
  vms: 'Backing up VMs',
  lxcs: 'Backing up LXCs'
};
// a job's outcome for a pool (@POOL) on screen, and the ones that went well
const POOL_OUTCOME_TEXT = {
  attached: 'Unlocked',
  already: 'Already unlocked',
  wrongpass: 'Wrong passphrase',
  failed: 'Failed',
  done: 'Backed up',
  incomplete: 'Incomplete',
  skipped: 'Skipped',
  detached: 'Ejected',
  busy: 'Busy, still attached'
};
const POOL_OUTCOME_GOOD = ['attached', 'already', 'done', 'detached'];
// a drive's state after its outcome in a job's attach or detach phase: phase -> outcome
// -> state; an outcome not listed leaves the drive as it was (a failed attach or a wrong
// passphrase exports it again, a busy eject leaves it attached)
const POOL_OUTCOME_STATES = {
  attach: { attached: 'attached', already: 'attached', wrongpass: 'connected', failed: 'connected' },
  detach: { detached: 'connected' }
};
// a pool's state (bkpstatus.txt) on screen, as a drive scan writes it into the log
const POOL_STATE_TEXT = {
  attached: 'Unlocked',
  unmounted: 'Imported, not mounted',
  connected: 'Connected, locked',
  absent: 'Not connected'
};
// a file a backup changed on the drive (@FILE): its change on screen, padded to one width
// so the paths line up in the log
const FILE_CHANGE_TEXT = {
  new: 'new',
  updated: 'updated',
  deleted: 'deleted',
  attrs: 'attrs'
};
const FILE_CHANGE_WIDTH = 8;
// a step's result (@STEP_END) as an icon
const STEP_RESULT_ICONS = {
  ok: 'fas fa-check',
  warn: 'fas fa-exclamation-triangle',
  failed: 'fas fa-times',
  cancelled: 'fas fa-ban'
};
// the jobs that can be cancelled, and the phases a cancel stops (an eject after it runs on)
const CANCELLABLE_JOBS = ['standard', 'checksum', 'vms'];
const CANCELLABLE_PHASES = ['backup', 'vms', 'lxcs'];

//// window settings ////

const WIZARD_ID = 'bkp__prompt';
// the gauge, and the grey-edged box the line of stages and the gauge each sit in
const GAUGE_CLASS = 'bkp__gauge';
const BOX_CLASS = 'bkp__box';
// the window's title, and its title while the log fills it (the info button's icon)
const WIZARD_TITLE = 'Server Backup';
const WIZARD_ICON = 'fad fa-sync';
const LOG_TITLE = 'Backup Log';
const LOG_ICON = 'fad fa-info-circle';
// on the window while the log fills it in place of the line and the gauge
const LOG_VIEW_CLASS = 'bkp--log';
const REFRESH_BUTTON = spinnerIds('bkp__refresh');
const DRIVE_JOBS = ['standard', 'checksum'];
const EXTERNAL_JOBS = ['attach', 'standard', 'checksum', 'detach'];
// the backup types of stage 1: [type, name, icon]
const BACKUP_TYPES = [
  ['external', 'External drives', 'fad fa-hdd'],
  ['vms', 'VMs/LXCs', 'fad fa-server']
];
// the drive backups of the backup stage: [action, name, icon]
const DRIVE_BACKUPS = [
  ['standard', 'Standard', 'fad fa-sync'],
  ['checksum', 'Checksum', 'fad fa-check-double']
];
// the stages: [key, title, icon]
const STAGES = [
  ['type', 'Type', 'fad fa-list-ul'],
  ['attach', 'Attach drive(s)', 'fad fa-plug'],
  ['unlock', 'Unlock drives', 'fad fa-lock-open'],
  ['backup', 'Back-up', 'fad fa-sync'],
  ['vms', 'VMs backup', 'fad fa-server'],
  ['lxcs', 'LXCs backup', 'fad fa-cube'],
  ['eject', 'Eject drives', 'fad fa-eject']
];
// the job phase a working stage shows the steps of, and whose steps fill its share of the bar
const STAGE_PHASES = { unlock: 'attach', backup: 'backup', vms: 'vms', lxcs: 'lxcs', eject: 'detach' };
// the VM backup's stages (one phase each, VMs then LXCs) and what their steps back up
const GUEST_STAGE_NOUNS = { vms: 'VM(s)', lxcs: 'LXC(s)' };
// each stage's weight on the bar, its share being its weight over the weights of the
// stages in the process: for external drives (100 in all) the three before Back-up 20%,
// the backup itself 75%, Eject the last 5%; for VMs/LXCs (85 in all) Type 5 / 85 and the
// VMs and LXCs 40 / 85 each
const STAGE_WEIGHTS = { type: 5, attach: 5, unlock: 10, backup: 75, vms: 40, lxcs: 40, eject: 5 };
// the stage each job begins in: the stages before it were done for the job to start
const JOB_FIRST_STAGES = {
  attach: 'unlock',
  standard: 'backup',
  checksum: 'backup',
  vms: 'vms',
  detach: 'eject'
};
// a step's results (@STEP_END) that count it whole on the bar
const STEP_GOOD_RESULTS = ['ok', 'warn'];
// an unlocked drive with less than this share of its space free has its bar in yellow
const LOW_SPACE_FRACTION = 0.1;
// an unlocked drive's line until the host has read its space
const CALCULATING_SPACE_TEXT = 'Calculating free space...';
// the start of an unlocked drive's button's id, its row's number after it
const DRIVE_DETAIL_PREFIX = 'bkp__pool-';
const NODE_ICONS = {
  done: 'fas fa-check',
  failed: 'fas fa-times',
  cancelled: 'fas fa-ban',
  skipped: 'fas fa-minus'
};
// the gauge's word while no job runs: stage -> [icon, word]
const GAUGE_IDLE_WORDS = {
  loading: ['fad fa-hdd', 'Reading'],
  offline: ['fad fa-wifi-slash', 'No answer'],
  locked: ['fad fa-lock', 'Locked'],
  ready: ['fad fa-lock-open', 'Ready'],
  nodrives: ['fad fa-unlink', 'No drives']
};
// the gauge's word for the last job's result: result -> [icon, word]
const GAUGE_RESULT_WORDS = {
  ok: ['fad fa-check', 'Done'],
  failed: ['fad fa-exclamation-triangle', 'Problems'],
  cancelled: ['fad fa-ban', 'Cancelled']
};

//// API ////

// Sends one request to the backup routes and answers its JSON, or throws HttpError.
// params, when given, are the query: backupRequest('GET', 'log', undefined, { id, offset })
// backupRequest('GET', 'status') -> { running, state, updated, pools }
function backupRequest(method, routePath, body, params = null) {
  const requestOptions = { method: method };
  if (body !== undefined) {
    requestOptions.headers = { 'Content-Type': 'text/plain' };
    requestOptions.body = body;
  }
  const routeUrl = apiURL(`${BACKUP_ROUTE}/${routePath}`, params);
  return requestJSON(routeUrl, requestOptions);
}

//// job model ////

// an empty job model; a new job's log starts a new one
function newJobModel() {
  return {
    logId: null,      // the log file's id (its inode), from the API
    offset: 0,        // bytes of the log read so far
    name: null,       // attach, standard, checksum, vms, detach
    started: 0,       // epoch ms, from @JOB
    phases: [],       // [{ name, steps: [step], pools: { pool: its @POOL outcome } }], in order
    progress: null,   // the running step's last @PROGRESS: { transferred, rate, eta }
    cancelRequested: false,
    done: null,       // { result: ok | failed | cancelled, summary }
    ended: 0,         // epoch ms, from @DONE (when it was read, from a host that logs none)
    lines: [],        // the log as text, events written out as sentences
    linesAdded: 0     // every line ever added, the trimmed ones too, so a redraw can
                      // tell how many are new
  };
}

// a step's name: "hdd4tb-03 · Media", a guest's "101 Files LXC", or a pool's "hdd4tb-03"
function stepLabel(step) {
  if (step.item === 'attach' || step.item === 'detach') {
    return step.group;
  }
  if (/^[0-9]+$/.test(step.group)) {
    return `${step.group} ${step.item}`;
  }
  return `${step.group} · ${step.item}`;
}

// A number field of an event, or null for "-": eventNumber('45') -> 45
function eventNumber(field) {
  if (field === undefined || field === '-' || field === '') {
    return null;
  }
  const parsedNumber = Number(field);
  if (Number.isNaN(parsedNumber)) {
    return null;
  }
  return parsedNumber;
}

// A text field of an event, '' for "-": eventText('93.66MB/s') -> '93.66MB/s'
function eventText(field) {
  if (field === undefined || field === '-') {
    return '';
  }
  return field;
}

// The time a status was written, from its UPDATED in the host's local time, in epoch ms
// (read in the page's time zone, the host's); null when unreadable.
// statusTimeMs('2026-11-27 14:03:22.123456789') -> 1795806202123
function statusTimeMs(updatedText) {
  const timeMatch = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?/.exec(updatedText || '');
  if (timeMatch === null) {
    return null;
  }
  const [, year, month, day, hours, minutes, seconds, fraction = '0'] = timeMatch;
  const monthIndex = Number(month) - 1;
  const milliseconds = Number(fraction.padEnd(3, '0'));
  const localTime = new Date(Number(year), monthIndex, Number(day), Number(hours),
    Number(minutes), Number(seconds), milliseconds);
  return localTime.getTime();
}

// adds a line to the model's text, keeping its newest MAX_JOB_LINES
function addJobLine(job, text) {
  job.lines.push(text);
  job.linesAdded += 1;
  if (job.lines.length > MAX_JOB_LINES) {
    job.lines.splice(0, job.lines.length - MAX_JOB_LINES);
  }
}

// the job's current phase, or null
function currentPhase(job) {
  if (job.phases.length === 0) {
    return null;
  }
  return job.phases[job.phases.length - 1];
}

// the step of the job's current phase that started last, or null
function currentStep(job) {
  const phase = currentPhase(job);
  if (phase === null) {
    return null;
  }
  let lastStep = null;
  phase.steps.forEach(step => {
    if (step) {
      lastStep = step;
    }
  });
  return lastStep;
}

// the phase of a job with a given name, or null: jobPhase(job, 'backup')
function jobPhase(job, phaseName) {
  const foundPhase = job.phases.find(phase => phase.name === phaseName);
  if (foundPhase === undefined) {
    return null;
  }
  return foundPhase;
}

// Reads one log line into the model: an "@" event updates it (and is written out as a
// sentence in its text), any other line is text.
// readLogLine(job, '@STEP|2|5|hdd4tb-03|Data')
function readLogLine(job, line) {
  if (line.charAt(0) !== '@') {
    addJobLine(job, line);
    return;
  }
  const fields = line.substring(1).split('|');
  const phase = currentPhase(job);
  switch (fields[0]) {
    case 'JOB': {
      job.name = fields[1];
      job.started = Number(fields[2]);
      const jobTitle = BACKUP_JOB_TITLES[job.name] || job.name;
      addJobLine(job, `=== ${jobTitle} ===`);
      break;
    }
    case 'PHASE': {
      job.phases.push({ name: fields[1], steps: [], pools: {} });
      job.progress = null;
      const phaseTitle = BACKUP_PHASE_TITLES[fields[1]] || fields[1];
      addJobLine(job, `--- ${phaseTitle} ---`);
      break;
    }
    case 'STEP': {
      if (phase === null) {
        break;
      }
      const step = {
        n: Number(fields[1]),
        count: Number(fields[2]),
        group: fields[3],
        item: fields[4],
        percent: null,
        result: null,
        detail: ''
      };
      phase.steps[step.n - 1] = step;
      job.progress = null;
      addJobLine(job, `> step ${step.n} of ${step.count}: ${stepLabel(step)}`);
      break;
    }
    case 'PROGRESS': {
      // the step's percent is kept on the step, for phaseFraction()
      job.progress = {
        transferred: eventText(fields[2]),
        rate: eventText(fields[3]),
        eta: eventText(fields[4])
      };
      const runningStep = currentStep(job);
      if (runningStep !== null) {
        runningStep.percent = eventNumber(fields[1]);
      }
      break;
    }
    case 'STEP_END': {
      if (phase === null) {
        break;
      }
      const endedStep = phase.steps[Number(fields[1]) - 1];
      if (!endedStep) {
        break;
      }
      endedStep.result = fields[2];
      endedStep.detail = fields[3] || '';
      job.progress = null;
      let endText = `  ${endedStep.result}`;
      if (endedStep.detail) {
        endText = `${endText}: ${endedStep.detail}`;
      }
      addJobLine(job, endText);
      break;
    }
    case 'FILE': {
      // '@FILE|updated|Documents/notes.txt' -> '  updated Documents/notes.txt'; the path
      // is the rest of the line, as it may hold a "|"
      const changeText = FILE_CHANGE_TEXT[fields[1]] || fields[1];
      const paddedChange = changeText.padEnd(FILE_CHANGE_WIDTH);
      const filePath = fields.slice(2).join('|');
      addJobLine(job, `  ${paddedChange}${filePath}`);
      break;
    }
    case 'FILE_MORE':
      addJobLine(job, `  ... and ${fields[1]} more change(s), not listed`);
      break;
    case 'POOL': {
      // kept per phase: a backup's own eject phase reports the same drives again
      if (phase !== null) {
        phase.pools[fields[1]] = fields[2];
      }
      const outcomeText = POOL_OUTCOME_TEXT[fields[2]] || fields[2];
      addJobLine(job, `  ${fields[1]}: ${outcomeText}`);
      break;
    }
    case 'CANCEL':
      job.cancelRequested = true;
      addJobLine(job, '!! cancel requested');
      break;
    case 'REFUSED':
      addJobLine(job, `!! ${fields[1]} refused: ${fields[2]} is running`);
      break;
    case 'DONE': {
      // '@DONE|standard|ok|1 of 1 drive(s) backed up|1797297003512'; the end time is the
      // last field, and a host script from before it was logged writes none
      let summary = fields[3] || '';
      let endedMs = null;
      if (fields.length >= 5) {
        summary = fields.slice(3, fields.length - 1).join('|');
        endedMs = eventNumber(fields[fields.length - 1]);
      }
      if (endedMs === null) {
        endedMs = Date.now();
      }
      job.done = { result: fields[2], summary: summary };
      job.ended = endedMs;
      addJobLine(job, `=== ${fields[2]}: ${job.done.summary} ===`);
      break;
    }
  }
}

//// flow ////

/**
 * The window's view of the backup: reads the status and the job log, and works out the
 * stage to draw. It reads once on open(), again after every action and refresh(), and
 * every BUSY_POLL_MS while the host is busy (hostBusy()); idle, it reads nothing.
 * new BackupFlow(onChange) then open(); onChange(flow) is called after every read and
 * action. close() stops it.
 *
 * stage: loading   nothing read yet, or the host has not scanned the drives yet
 *        offline   the API did not answer
 *        running   a job runs, or one asked for has not begun yet (pending)
 *        finished  a job this window watched has ended, until acknowledge() or its result
 *                  expires (resultExpired)
 *        ready     no job runs and a drive is attached
 *        locked    no drive attached, one connected (or imported but not mounted)
 *        nodrives  no backup drive connected
 */
class BackupFlow {

  constructor(onChange) {
    this.onChange = onChange;
    this.status = null;
    this.job = newJobModel();
    this.offline = false;
    // the action asked for and not begun yet: { jobName, title, requested }
    this.pending = null;
    // a request to start an action is on its way, so a second press sends nothing
    this.sending = false;
    // a rescan asked for: { asked, updated }, the status time it waits to change from
    this.rescan = null;
    // Refresh asked for a read of the host's state, and it has not landed yet
    this.refreshing = false;
    // when a read first found the job's lock gone but the status still the one written
    // during the job (see statusSettling()), or null
    this.settleSince = null;
    // the drive scans' lines written into the log since the job on show began; a new
    // job's log starts with them, as the host writes nothing for a scan
    this.scanLines = [];
    // jobs started at or before this were over before this window looked
    this.acknowledgedStarted = null;
    this.closed = false;
    // ends the wait for the next read early; wakeAsked keeps a wake asked for mid-read
    this.wakeUp = null;
    this.wakeAsked = false;
  }

  // starts reading
  open() {
    this.pollLoop();
  }

  // stops reading; a late answer is dropped
  close() {
    this.closed = true;
    this.wake();
  }

  // reads now: an action, Refresh, or close()
  wake() {
    this.wakeAsked = true;
    if (this.wakeUp !== null) {
      this.wakeUp();
    }
  }

  // true while the host is working on something this window waits for: a job runs (or
  // holds its lock after its last line, which a stale status keeps true through a
  // dropped connection), it has let go of its lock and not yet written the drives'
  // state, a job asked for has not begun, a drive scan is awaited, or the first status
  // (the API asked for a scan)
  hostBusy() {
    const lockHeld = this.status !== null && this.status.running !== null;
    const stage = this.stage;
    if (lockHeld || this.pending !== null || this.rescan !== null || this.statusSettling()) {
      return true;
    }
    return stage === 'running' || stage === 'loading';
  }

  // True while the job on show has ended but the status is still the one it wrote when it
  // began (statusBeforeJobEnd): the host writes the drives' state after a job only once
  // its lock is gone, so the next reads bring it. Given up on after SETTLE_WAIT_MS, so a
  // status the host never rewrites stops the reads.
  statusSettling() {
    if (!this.statusBeforeJobEnd) {
      this.settleSince = null;
      return false;
    }
    if (this.settleSince === null) {
      this.settleSince = Date.now();
    }
    const settlingMs = Date.now() - this.settleSince;
    return settlingMs < SETTLE_WAIT_MS;
  }

  // Reads the status and the log until closed: every BUSY_POLL_MS while the host is
  // busy, otherwise only when woken (an action, Refresh, or close()).
  async pollLoop() {
    while (!this.closed) {
      this.wakeAsked = false;
      // a Refresh pressed during a read is answered by the next one
      const readAnswersRefresh = this.refreshing;
      await this.readAll();
      if (this.closed) {
        return;
      }
      if (readAnswersRefresh) {
        this.refreshing = false;
      }
      this.notify();
      if (this.wakeAsked) {
        continue;
      }
      const hostBusy = this.hostBusy();
      await new Promise(resolve => {
        let pollTimer = null;
        if (hostBusy) {
          pollTimer = setTimeout(resolve, BUSY_POLL_MS);
        }
        this.wakeUp = () => {
          if (pollTimer !== null) {
            clearTimeout(pollTimer);
          }
          resolve();
        };
      });
      this.wakeUp = null;
    }
  }

  // tells the window something changed
  notify() {
    if (!this.closed) {
      this.onChange(this);
    }
  }

  // Reads the status and the new log lines; sets offline when the API did not answer.
  async readAll() {
    try {
      const [statusAnswer] = await Promise.all([
        backupRequest('GET', 'status'),
        this.readLog()
      ]);
      this.status = statusAnswer;
      this.offline = false;
    } catch (error) {
      if (!this.offline) {
        reportError('reading the backup status', error);
      }
      this.offline = true;
      return;
    }
    this.settlePending();
    this.settleRescan();
  }

  // Reads the log from where the last read ended, starting a new model when the API
  // says a new job's log began. A long log comes in chunks, read on to its end.
  async readLog() {
    const logIdText = this.job.logId || '';
    let chunk = await backupRequest('GET', 'log', undefined, { id: logIdText, offset: this.job.offset });
    if (chunk.reset === true) {
      this.job = newJobModel();
      this.scanLines.forEach(scanLine => addJobLine(this.job, scanLine));
      this.scanLines = [];
    }
    for (;;) {
      this.job.logId = chunk.id;
      this.job.offset = chunk.offset;
      chunk.text.split('\n').forEach(line => {
        if (line !== '') {
          readLogLine(this.job, line);
        }
      });
      if (chunk.offset >= chunk.size || chunk.text === '') {
        break;
      }
      chunk = await backupRequest('GET', 'log', undefined, { id: chunk.id, offset: chunk.offset });
    }
    // the job on show when the window opened is not one it watched end
    if (this.acknowledgedStarted === null) {
      this.acknowledgedStarted = 0;
      if (this.job.done !== null) {
        this.acknowledgedStarted = this.job.started;
      }
    }
  }

  // Ends the wait for a job asked for: begun, or never started.
  settlePending() {
    if (this.pending === null) {
      return;
    }
    if (this.job.started >= this.pending.requested) {
      this.pending = null;
      return;
    }
    const waitedMs = Date.now() - this.pending.asked;
    if (waitedMs > JOB_START_WAIT_MS) {
      const jobTitle = this.pending.title.toLowerCase();
      this.pending = null;
      reportException(`starting the ${jobTitle}`,
        'The server did not start the job. Is its file monitor running?');
    }
  }

  // Ends a rescan once the host has written a new status, or given up, and writes what
  // it found into the log.
  settleRescan() {
    if (this.rescan === null || this.status === null) {
      return;
    }
    const waitedMs = Date.now() - this.rescan.asked;
    if (this.status.updated !== this.rescan.updated) {
      this.rescan = null;
      this.logScanResult();
    } else if (waitedMs > RESCAN_WAIT_MS) {
      this.rescan = null;
      this.addScanLine('  no answer from the server');
    }
  }

  // Adds a drive scan's line to the log on show, kept for the next job's log too.
  // addScanLine('--- Looking for drives ---')
  addScanLine(text) {
    addJobLine(this.job, text);
    this.scanLines.push(text);
  }

  // Writes each drive's state after a scan, then how many are connected:
  // "  hdd4tb-03: Connected, locked", "  1 drive(s) connected"
  logScanResult() {
    this.status.pools.forEach(pool => {
      const stateText = POOL_STATE_TEXT[pool.state] || pool.state;
      this.addScanLine(`  ${pool.name}: ${stateText}`);
    });
    const connectedPools = this.status.pools.filter(pool => pool.state !== 'absent');
    if (connectedPools.length === 0) {
      this.addScanLine('  no backup drive connected');
    } else {
      this.addScanLine(`  ${connectedPools.length} drive(s) connected`);
    }
  }

  // where the backup stands (see the class comment)
  get stage() {
    if (this.offline) {
      return 'offline';
    }
    // updated is null until the host has scanned the drives (the API asked it to)
    if (this.status === null || this.status.updated === null) {
      return 'loading';
    }
    if (this.pending !== null) {
      return 'running';
    }
    const lockedJob = this.status.running;
    const lockedJobDone = this.job.done !== null && this.job.name === lockedJob;
    if (lockedJob !== null && !lockedJobDone) {
      return 'running';
    }
    const unseenResult = this.job.done !== null && this.job.started > this.acknowledgedStarted;
    if (unseenResult && !this.resultExpired) {
      return 'finished';
    }
    if (this.poolsIn('attached').length > 0) {
      return 'ready';
    }
    if (this.poolsIn('connected').length > 0 || this.poolsIn('unmounted').length > 0) {
      return 'locked';
    }
    return 'nodrives';
  }

  // the running job's name, the one asked for while it has not begun, or null
  get runningJob() {
    if (this.pending !== null) {
      return this.pending.jobName;
    }
    if (this.status !== null && this.status.running) {
      return this.status.running;
    }
    return null;
  }

  // True when the job on show has ended (@DONE) but the status is still the one it wrote
  // when it began (its STATE the job's name, not idle), so its drives' states are from
  // before the job: the host rewrites it only after the job lets go of its lock.
  get statusBeforeJobEnd() {
    const status = this.status;
    const job = this.job;
    if (status === null || status.updated === null || job.done === null) {
      return false;
    }
    return status.state !== 'idle' && status.state === job.name;
  }

  // when the job on show's result stops being shown (RESULT_KEEP_MS after it ended), or
  // null while it runs
  get resultExpiresAt() {
    if (this.job.done === null) {
      return null;
    }
    return this.job.ended + RESULT_KEEP_MS;
  }

  // true once the job on show ended more than RESULT_KEEP_MS ago
  get resultExpired() {
    const expiresAt = this.resultExpiresAt;
    return expiresAt !== null && Date.now() >= expiresAt;
  }

  // True when the status was written before the last job's result expired (or its time is
  // unreadable): a drive it found connected may have been unplugged since, so it is not
  // counted until a check looks again. A drive the host has imported (attached, unmounted)
  // stays as it is.
  get statusStale() {
    const status = this.status;
    if (status === null || status.updated === null || !this.resultExpired) {
      return false;
    }
    const writtenMs = statusTimeMs(status.updated);
    return writtenMs === null || writtenMs < this.resultExpiresAt;
  }

  // The drives as they stand: the host's status, with the job's outcomes for each drive
  // (POOL_OUTCOME_STATES) applied while that status is from before the job ended, so an
  // unlock or eject shows its result at once rather than when the host next writes; a
  // drive a stale status (statusStale) found connected is counted absent.
  // pools -> [{ name, state, lastBackup, shares, free, size }]
  get pools() {
    if (this.status === null) {
      return [];
    }
    if (this.statusStale) {
      return this.status.pools.map(pool => {
        if (pool.state !== 'connected') {
          return pool;
        }
        return { ...pool, state: 'absent' };
      });
    }
    if (!this.statusBeforeJobEnd) {
      return this.status.pools;
    }
    const jobStates = {};
    this.job.phases.forEach(phase => {
      const outcomeStates = POOL_OUTCOME_STATES[phase.name];
      if (outcomeStates === undefined) {
        return;
      }
      Object.entries(phase.pools).forEach(([poolName, outcome]) => {
        if (outcomeStates[outcome] !== undefined) {
          jobStates[poolName] = outcomeStates[outcome];
        }
      });
    });
    return this.status.pools.map(pool => {
      const stateAfterJob = jobStates[pool.name];
      if (stateAfterJob === undefined) {
        return pool;
      }
      return { ...pool, state: stateAfterJob };
    });
  }

  // the pools in one state: poolsIn('attached') -> [{ name, state, lastBackup, shares }]
  poolsIn(poolState) {
    return this.pools.filter(pool => pool.state === poolState);
  }

  // the newest last backup of any pool ("2026-11-20 15:12"), or null
  get lastBackup() {
    if (this.status === null) {
      return null;
    }
    const backupDates = this.status.pools
      .map(pool => pool.lastBackup)
      .filter(lastBackup => lastBackup && lastBackup !== 'never')
      .sort();
    if (backupDates.length === 0) {
      return null;
    }
    return backupDates[backupDates.length - 1];
  }

  // what the running job is doing: "Backing up", "Cancelling...", "Waiting for the server..."
  get phaseText() {
    const phase = currentPhase(this.job);
    if (this.pending !== null || phase === null) {
      return 'Waiting for the server...';
    }
    const cancelling = this.job.cancelRequested && this.job.done === null;
    if (cancelling && CANCELLABLE_PHASES.includes(phase.name)) {
      return 'Cancelling...';
    }
    return BACKUP_PHASE_TITLES[phase.name] || phase.name;
  }

  // The current step's detail: "220GiB · 93.66MB/s · 0:02:22 left", or ''.
  get progressDetail() {
    const progress = this.job.progress;
    if (progress === null || this.pending !== null) {
      return '';
    }
    const detailParts = [];
    if (progress.transferred) {
      detailParts.push(progress.transferred);
    }
    if (progress.rate) {
      detailParts.push(progress.rate);
    }
    if (progress.eta) {
      detailParts.push(`${progress.eta} left`);
    }
    return detailParts.join(' · ');
  }

  // true while the running job can be cancelled: a backup or VM backup not already stopping
  get canCancel() {
    if (this.stage !== 'running' || this.pending !== null) {
      return false;
    }
    return CANCELLABLE_JOBS.includes(this.runningJob) && !this.job.cancelRequested;
  }

  // the job's log as text, newest line last
  get logText() {
    return this.job.lines.join('\n');
  }

  // Asks the API for an action, then waits for its job to begin; answers true when it
  // was started. A busy answer is shown as a notice; a press while one is on its way
  // sends nothing.
  async start(action, body) {
    if (this.sending) {
      return false;
    }
    this.sending = true;
    let answer = null;
    try {
      answer = await backupRequest('POST', action, body);
    } catch (error) {
      reportError(`starting the backup action ${action}`, error);
      return false;
    } finally {
      this.sending = false;
    }
    if (answer.result === 'busy') {
      const runningTitle = BACKUP_JOB_TITLES[answer.running] || answer.running;
      showPopup(`[backup] ${runningTitle} is running; try again once it finishes.`);
      this.wake();
      return false;
    }
    const startsJob = action !== 'cancel' && action !== 'status';
    if (answer.result === 'started' && startsJob) {
      const jobName = action.replace('_eject', '');
      this.pending = {
        jobName: jobName,
        title: BACKUP_JOB_TITLES[jobName] || action,
        requested: answer.requested,
        // the page's own clock for the give-up wait: requested is the API's clock,
        // and the two can disagree
        asked: Date.now()
      };
    }
    this.notify();
    this.wake();
    return true;
  }

  // Unlocks (attaches) the connected drives with a passphrase.
  unlock(passphrase) {
    return this.start('attach', passphrase);
  }

  // Runs a backup: backupAction standard, checksum or vms; ejectAfter detaches the
  // drives after a drive backup.
  backup(backupAction, ejectAfter) {
    let action = backupAction;
    if (ejectAfter === true && backupAction !== 'vms') {
      action = `${backupAction}_eject`;
    }
    return this.start(action);
  }

  // stops the running backup or VM backup
  cancel() {
    return this.start('cancel');
  }

  // detaches the attached drives
  eject() {
    return this.start('detach');
  }

  // Reads the status and the log now, as the host last wrote them, asking it for
  // nothing (Refresh, which spins until the read lands).
  refresh() {
    this.refreshing = true;
    this.notify();
    this.wake();
  }

  // asks the host to scan the drives again (the attach stage's check button); the log
  // gets the scan's heading (once while one is awaited) and, later, what it found
  rescanDrives() {
    let updatedBefore = null;
    if (this.status !== null) {
      updatedBefore = this.status.updated;
    }
    if (this.rescan === null) {
      this.addScanLine('--- Looking for drives ---');
    }
    this.rescan = { asked: Date.now(), updated: updatedBefore };
    return this.start('status');
  }

  // the finished job has been seen: the stage goes back to the drives
  acknowledge() {
    this.forgetResult();
    this.notify();
  }

  // The job on show is no longer finished, telling no one: the window clearing its result
  // (clearResult()) draws itself after.
  forgetResult() {
    this.acknowledgedStarted = this.job.started;
  }
}

//// window ////

// Opens the wizard and starts reading the backup's state. actions.onBack is its Back
// (server.js: the options window's main panel): openBackupWizard({ onBack }).
export function openBackupWizard(actions = {}) {
  if (App.backupWizard) {
    return;
  }
  removeDropdowns();
  const stageRows = STAGES.map(([key, title, icon]) => `
    <div class="bkp__stage" id="bkp__stage-${key}">
      <div class="bkp__node"><span class="bkp__num"></span><i class="bkp__node-icon"></i></div>
      <div class="bkp__content">
        <div class="bkp__head"><i class="${icon}"></i><span class="bkp__stage-title">${title}</span></div>
        <div class="bkp__sub bkp__small" id="bkp__sub-${key}"></div>
        <div class="bkp__drives" id="bkp__drives-${key}"></div>
        <div class="bkp__body" id="bkp__body-${key}"></div>
      </div>
    </div>`).join('');
  const win = promptWindow(WIZARD_ID, `
    ${windowTitleTemplate({ icon: WIZARD_ICON, text: WIZARD_TITLE, titleId: 'bkp__title' })}
    <div class="bkp__line ${BOX_CLASS}">${stageRows}</div>
    <div class="${GAUGE_CLASS} ${BOX_CLASS}" id="bkp__gauge">
      <button class="bkp__info" id="bkp__log" title="Backup log"><i class="${LOG_ICON}"></i></button>
      <div class="bkp__gauge-head">
        <i id="bkp__gauge-icon"></i>
        <span class="bkp__gauge-big" id="bkp__gauge-big"></span>
      </div>
      <div class="progress_grid"><div class="bar_progress" id="bkp__bar"></div></div>
      <div class="bkp__gauge-small bkp__small" id="bkp__gauge-small"></div>
    </div>
    <div id="bkp__logslot"></div>
    <div class="win-actions">
      ${closeButtonTemplate({
        buttonId: 'bkp__close', onClose: () => closeBackupWizard(), buttonClass: 'win-action'
      })}
      ${gridButtonTemplate({ buttonId: 'bkp__back', icon: 'fad fa-arrow-left', buttonClass: 'win-action' })}
      ${gridButtonTemplate({
        buttonId: 'bkp__refresh',
        icon: 'fad fa-sync-alt',
        buttonClass: 'win-action',
        ...REFRESH_BUTTON,
        iconSpinner: true
      })}
    </div>
  `);
  const wizard = {
    win: win,
    // what Back does
    onBack: actions.onBack,
    flow: null,
    gauge: document.getElementById('bkp__gauge'),
    // an unlocked drive's details (openDriveDetail()): open in the wizard's place, and a
    // press waiting on the Disks window's module
    driveDetailOpen: false,
    drivePressed: false,
    // stage 1's pick: external or vms
    backupType: 'external',
    // the attach stage's check button was pressed (a drive scan was asked for)
    attachChecked: false,
    // the backup stage's pick for a drive backup: standard or checksum
    driveBackup: 'standard',
    ejectAfter: true,
    ejectSwitch: null,
    showLog: false,
    // the stages' controls on screen, so they are drawn again only when they change
    drawnControls: '',
    // what this window saw end: the last drive backup's and eject's outcomes, and the
    // last VM backup's job model
    lastBackupDone: null,
    lastEjectDone: null,
    lastGuestJob: null,
    // the start time of the job whose result was cleared (clearResult()), so the window
    // starts over from it
    clearedStarted: null,
    // redraws the window when the result on show expires (armResultExpiry())
    expiryTimer: null,
    // the log as drawn into its box: { box, job, linesAdded }, or null
    drawnLog: null
  };
  wizard.flow = new BackupFlow(() => drawWizard(wizard));
  App.backupWizard = wizard;
  onButtons(win, button => pressButton(wizard, button));
  wizard.flow.open();
  drawWizard(wizard);
}

// Closes the wizard; a running job goes on on the server.
export function closeBackupWizard() {
  const wizard = App.backupWizard;
  if (!wizard) {
    return;
  }
  App.backupWizard = null;
  wizard.flow.close();
  clearTimeout(wizard.expiryTimer);
  dropEjectSwitch(wizard);
  wizard.win.remove();
  const disksModule = loadDriveDetail.loaded();
  if (wizard.driveDetailOpen && disksModule) {
    wizard.driveDetailOpen = false;
    disksModule.closeDisksWindow();
  }
}

//// gauge ////

// fills the gauge's progress bar to a percent, 0-100
function setGaugeBar(percent) {
  document.getElementById('bkp__bar').style.width = `${percent}%`;
}

// The gauge shows the last job's result: one this window watched end, or one that ended
// before it opened (the wizard closed meanwhile), until a new job starts or the result is
// cleared (clearResult()).
function gaugeShowsResult(wizard) {
  const flow = wizard.flow;
  const stage = flow.stage;
  if (flow.job.done === null || flow.job.started === wizard.clearedStarted) {
    return false;
  }
  const resultStages = ['finished', 'ready', 'locked', 'nodrives'];
  return resultStages.includes(stage);
}

// A job's start time as the drives' dates are written: 1795819739717 -> "2026-11-27 17:38"
function startTimeText(epochMs) {
  const startDate = new Date(epochMs);
  const year = startDate.getFullYear();
  const month = String(startDate.getMonth() + 1).padStart(2, '0');
  const day = String(startDate.getDate()).padStart(2, '0');
  const hours = String(startDate.getHours()).padStart(2, '0');
  const minutes = String(startDate.getMinutes()).padStart(2, '0');
  return `${year}-${month}-${day} ${hours}:${minutes}`;
}

// The job whose progress the gauge shows: the one running (or asked for), or the one
// whose result it shows, or null.
function shownJobName(wizard) {
  const flow = wizard.flow;
  const runningJob = flow.runningJob;
  if (runningJob !== null) {
    return runningJob;
  }
  if (gaugeShowsResult(wizard)) {
    return flow.job.name;
  }
  return null;
}

// How far a job's phase got, 0-1: each of its steps an equal share, one that went well
// (ok, warn) counted whole and any other by its last percent, so a failed or cancelled
// step counts as far as it got. A phase not begun (null) or with no step yet is 0.
// phaseFraction({ steps: [{ count: 3, result: 'ok' }, { count: 3, result: null, percent: 40 }] })
//   -> (1 + 0.4) / 3 = 0.47
function phaseFraction(phase) {
  if (phase === null) {
    return 0;
  }
  const steps = phase.steps.filter(step => step);
  if (steps.length === 0) {
    return 0;
  }
  const stepCount = steps[0].count;
  if (stepCount <= 0) {
    return 0;
  }
  let stepsDone = 0;
  steps.forEach(step => {
    if (STEP_GOOD_RESULTS.includes(step.result)) {
      stepsDone += 1;
    } else if (step.percent !== null) {
      const stepShare = step.percent / 100;
      stepsDone += stepShare;
    }
  });
  return stepsDone / stepCount;
}

// The stages' weights added up: stagesWeight(['type', 'attach', 'unlock']) -> 20
function stagesWeight(stageKeys) {
  let weightSum = 0;
  stageKeys.forEach(key => {
    weightSum += STAGE_WEIGHTS[key];
  });
  return weightSum;
}

// How far the whole process has got, 0-100, each of its stages its share by weight
// (STAGE_WEIGHTS): the stages of the backup type picked (all five for external drives;
// Type, VMs backup and LXCs backup for VMs/LXCs), any not skipped.
// While a job runs, or its result is on the gauge, the stages before the one it began in
// count whole and each of its stages by how far its phase got (phaseFraction()), the
// running step at its live percent, so the rsync's or vzdump's percent moves the bar
// through Back-up's share (the VMs' and LXCs'), and a failed or cancelled job leaves the bar
// where it stopped. Otherwise the stages done in a row from Type count whole, up to the first that
// is not, Type (always picked) only with a stage after it, so a fresh start is at 0%.
// With external drives, unlocked, and Data done of three shares with Regions at 45%:
// (20 + 75 × (1 + 0.45) / 3) / 100 -> 56
function processPercent(wizard, states) {
  const flow = wizard.flow;
  const processKeys = STAGES.map(([key]) => key).filter(key => states[key].state !== 'skipped');
  const processWeight = stagesWeight(processKeys);
  const jobName = shownJobName(wizard);
  const firstJobStage = processKeys.indexOf(JOB_FIRST_STAGES[jobName]);
  let weightDone = 0;
  if (firstJobStage !== -1) {
    weightDone = stagesWeight(processKeys.slice(0, firstJobStage));
    // a job asked for and not begun, or not yet in the log read, has nothing done; the
    // model still holds the one before
    const jobInModel = flow.pending === null && flow.job.name === jobName;
    if (jobInModel) {
      processKeys.slice(firstJobStage).forEach(key => {
        const stagePhase = jobPhase(flow.job, STAGE_PHASES[key]);
        const stageWeightDone = STAGE_WEIGHTS[key] * phaseFraction(stagePhase);
        weightDone += stageWeightDone;
      });
    }
  } else {
    let firstNotDone = processKeys.findIndex(key => states[key].state !== 'done');
    if (firstNotDone === -1) {
      firstNotDone = processKeys.length;
    }
    if (firstNotDone > 1) {
      weightDone = stagesWeight(processKeys.slice(0, firstNotDone));
    }
  }
  const processShare = weightDone / processWeight;
  return Math.floor(processShare * 100);
}

// Draws the gauge over the bar, which shows how far the whole process has got
// (processPercent()): the running job's phase with the percent under the bar, the last
// job's result with its start time (the bar in the result's colour, stopped where the job
// did), or where the drives stand with the last backup under the bar.
function drawGauge(wizard, states) {
  const flow = wizard.flow;
  const stage = flow.stage;
  const barPercent = processPercent(wizard, states);
  wizard.gauge.className = `${GAUGE_CLASS} ${BOX_CLASS} is-${stage}`;
  let icon = '';
  let big = '';
  let small = '';
  if (stage === 'running') {
    big = flow.phaseText;
    small = `${barPercent}%`;
  } else if (gaugeShowsResult(wizard)) {
    const jobResult = flow.job.done.result;
    [icon, big] = GAUGE_RESULT_WORDS[jobResult] || GAUGE_RESULT_WORDS.failed;
    wizard.gauge.classList.add(`is-${jobResult}`);
    small = `started ${startTimeText(flow.job.started)}`;
  } else if (wizard.backupType === 'vms' && stage !== 'loading' && stage !== 'offline') {
    // a VM backup is ready whatever the drives are doing
    icon = 'fad fa-server';
    big = 'Ready';
  } else {
    [icon, big] = GAUGE_IDLE_WORDS[stage];
    if (flow.lastBackup) {
      small = `last ${flow.lastBackup}`;
    }
  }
  setGaugeBar(barPercent);
  document.getElementById('bkp__gauge-icon').className = icon;
  document.getElementById('bkp__gauge-big').textContent = big;
  document.getElementById('bkp__gauge-small').textContent = small;
}

//// stages ////

// Keeps what the job on show says: the backup type a running job, or the one whose result
// the gauge shows, belongs to, and the last backup and eject outcomes, which stay on the
// line after the stage moves on.
function noteJob(wizard) {
  const flow = wizard.flow;
  const job = flow.job;
  // the job running, or the one whose result the gauge shows (until a type is picked)
  const shownJob = shownJobName(wizard);
  if (shownJob === 'vms') {
    wizard.backupType = 'vms';
  } else if (EXTERNAL_JOBS.includes(shownJob)) {
    wizard.backupType = 'external';
  }
  // a job whose result was cleared is forgotten (clearResult())
  if (job.done === null || job.started === wizard.clearedStarted) {
    return;
  }
  if (DRIVE_JOBS.includes(job.name)) {
    wizard.lastBackupDone = { name: job.name, started: job.started, ...job.done };
  }
  if (job.name === 'vms') {
    wizard.lastGuestJob = job;
  }
  if (job.name === 'detach') {
    wizard.lastEjectDone = { started: job.started, ...job.done };
  }
  // a backup with Eject when finished ends with its own eject phase, whose outcome is kept
  // apart from the backup's, so a drive left busy colours Eject only
  const ejectPhase = jobPhase(job, 'detach');
  if (job.name !== 'detach' && ejectPhase !== null) {
    wizard.lastBackupDone = backupOutcome(job);
    wizard.lastEjectDone = ejectOutcome(job, ejectPhase);
  }
}

// The backup phase of a backup with Eject when finished, as a backup job's outcome, from
// its @POOL outcomes: { name, started, result, summary }, ok when every drive was backed
// up. backupOutcome(job) -> { name: 'standard', ..., result: 'ok', summary: '1 of 1 drive(s) backed up' }
function backupOutcome(job) {
  const backupPhase = jobPhase(job, 'backup');
  let poolOutcomes = [];
  if (backupPhase !== null) {
    poolOutcomes = Object.values(backupPhase.pools);
  }
  const donePools = poolOutcomes.filter(outcome => outcome === 'done');
  let backupResult = 'failed';
  if (poolOutcomes.length > 0 && donePools.length === poolOutcomes.length) {
    backupResult = 'ok';
  }
  const backupSummary = `${donePools.length} of ${poolOutcomes.length} drive(s) backed up`;
  return { name: job.name, started: job.started, result: backupResult, summary: backupSummary };
}

// The eject phase of a backup with Eject when finished, as a detach job's outcome:
// { started, result, summary }, ok when every drive was ejected.
function ejectOutcome(job, ejectPhase) {
  const ejectSteps = ejectPhase.steps.filter(step => step);
  const ejectedSteps = ejectSteps.filter(step => step.result === 'ok');
  let ejectResult = 'failed';
  if (ejectSteps.length > 0 && ejectedSteps.length === ejectSteps.length) {
    ejectResult = 'ok';
  }
  const ejectSummary = `${ejectedSteps.length} of ${ejectSteps.length} drive(s) ejected`;
  return { started: job.started, result: ejectResult, summary: ejectSummary };
}

// a result as a stage state, as the gauge colours it: ok -> done, cancelled -> cancelled,
// anything else -> failed
function resultState(result) {
  if (result === 'ok') {
    return 'done';
  }
  if (result === 'cancelled') {
    return 'cancelled';
  }
  return 'failed';
}

// true until the host has answered with a status (loading), and while it does not answer
// (offline): the drives' states on hand are none, or old
function drivesUnknown(flow) {
  const stage = flow.stage;
  return stage === 'loading' || stage === 'offline';
}

// The attach stage: { state, text, open, hidden }. Its check button asks the host to look
// for the drives, the one way the wizard learns of a drive plugged in or unplugged, and
// starts the window over (clearResult()). Done once a drive is connected, or while a job
// runs or this window shows one it watched end (it got past this stage), keeping the check
// button while no job runs, so a drive added or unplugged since can be checked for;
// otherwise open with the button, and failed (still open) when it looked and found none.
// It says how many drives are connected until the backup or an eject begins
// (pastUnlock), as they change the drives' state.
function attachState(wizard, driveCount, pastUnlock) {
  const flow = wizard.flow;
  const stage = flow.stage;
  if (wizard.backupType === 'vms') {
    return { state: 'skipped', hidden: true };
  }
  if (stage === 'loading') {
    return { state: 'waiting', text: '' };
  }
  if (stage === 'offline') {
    return { state: 'waiting', text: '' };
  }
  let connectedText = '';
  if (driveCount > 0 && !pastUnlock) {
    connectedText = `${driveCount} drive(s) connected`;
  }
  if (stage === 'running') {
    return { state: 'done', text: connectedText };
  }
  if (flow.rescan !== null) {
    return { state: 'working', text: 'Looking for the drives...' };
  }
  if (stage === 'finished' || driveCount > 0) {
    return { state: 'done', text: connectedText, open: true };
  }
  if (wizard.attachChecked) {
    return { state: 'failed', text: 'No backup drive(s) found', open: true };
  }
  return { state: 'open', text: '' };
}

// Why the last unlock failed: "Wrong passphrase" when a drive refused it (every drive has
// the same one), else the job's summary ("no backup drives connected").
function unlockFailureText(job) {
  const attachPhase = jobPhase(job, 'attach');
  if (attachPhase !== null && Object.values(attachPhase.pools).includes('wrongpass')) {
    return 'Wrong passphrase';
  }
  return job.done.summary;
}

// The unlock stage: { state, text, open, hidden, listSpace }. Done once a drive is
// unlocked, listing each one's free space (listSpace), with the passphrase box still there
// for a drive left locked (one connected since) unless a job runs. Once the backup or an
// eject begins (pastUnlock) it stays done, with neither the space, which the backup
// changes, nor the box, as an eject leaves the drives locked; the check button starts over.
function unlockState(wizard, runningJob, attachedCount, lockedCount, pastUnlock) {
  const flow = wizard.flow;
  const job = flow.job;
  const unlockFailed = job.name === 'attach' && job.done !== null && job.done.result !== 'ok';
  const canUnlock = lockedCount > 0 && flow.stage !== 'running';
  let unlockedText = '';
  if (attachedCount > 0) {
    unlockedText = `${attachedCount} drive(s) unlocked`;
  }
  if (wizard.backupType === 'vms') {
    return { state: 'skipped', hidden: true };
  }
  if (runningJob === 'attach') {
    return { state: 'working', text: '' };
  }
  // a drive check under way may change which drives there are to unlock
  if (drivesUnknown(flow) || flow.rescan !== null) {
    return { state: 'waiting', text: '' };
  }
  if (pastUnlock) {
    return { state: 'done', text: unlockedText };
  }
  if (attachedCount > 0) {
    // an unlock that left a drive behind says so
    let unlockText = unlockedText;
    if (unlockFailed) {
      unlockText = job.done.summary;
    } else if (lockedCount > 0) {
      unlockText = `${unlockText}, ${lockedCount} locked`;
    }
    return { state: 'done', text: unlockText, open: canUnlock, listSpace: true };
  }
  // the reason stays while the gauge shows the failed unlock's result, which is all it says
  if (unlockFailed && gaugeShowsResult(wizard)) {
    return { state: 'failed', text: unlockFailureText(job), open: canUnlock };
  }
  if (lockedCount > 0) {
    return { state: 'open', text: '' };
  }
  // the attach stage asks for the drive
  return { state: 'waiting', text: '' };
}

// true while a drive backup runs its own eject phase (Eject when finished)
function ejectingAfterBackup(flow, runningJob) {
  const phase = currentPhase(flow.job);
  if (!DRIVE_JOBS.includes(runningJob) || flow.pending !== null || phase === null) {
    return false;
  }
  return phase.name === 'detach';
}

// The drive backup stage: { state, text, open, hidden }; hidden for VMs/LXCs. A result
// stays on the line, with Start again while there is something to back up to.
function backupState(wizard, runningJob, attachedCount) {
  const flow = wizard.flow;
  const stage = flow.stage;
  const backupDone = wizard.lastBackupDone;
  if (wizard.backupType === 'vms') {
    return { state: 'skipped', hidden: true };
  }
  // its backup phase over, while its own eject phase runs
  if (ejectingAfterBackup(flow, runningJob)) {
    const phaseOutcome = backupOutcome(flow.job);
    return { state: resultState(phaseOutcome.result), text: phaseOutcome.summary };
  }
  if (DRIVE_JOBS.includes(runningJob)) {
    return { state: 'working', text: '' };
  }
  if (drivesUnknown(flow)) {
    return { state: 'waiting', text: '' };
  }
  // the result stays through a later unlock or eject, without Start while that runs
  if (backupDone !== null) {
    const canStartAgain = stage !== 'running' && attachedCount > 0;
    return { state: resultState(backupDone.result), text: backupDone.summary, open: canStartAgain };
  }
  if (stage === 'running') {
    return { state: 'waiting', text: '' };
  }
  if (attachedCount === 0) {
    return { state: 'waiting', text: '' };
  }
  return { state: 'open', text: 'Choose Standard or Checksum' };
}

// How a VM backup's phase ended, for its stage: { result, summary }, ok when every guest
// of the phase was backed up, cancelled when a step was, failed otherwise. A phase a
// cancelled job never reached is Not started; any other with no step is Completed when the
// job went well (a log from before the VMs and LXCs were apart), else takes the job's own
// result and summary (a failure before it began).
// guestPhaseOutcome(job, 'vms') -> { result: 'failed', summary: '3 of 4 VM(s) completed' }
function guestPhaseOutcome(job, stageKey) {
  const phase = jobPhase(job, STAGE_PHASES[stageKey]);
  let steps = [];
  if (phase !== null) {
    steps = phase.steps.filter(step => step);
  }
  if (phase === null && job.done.result === 'cancelled') {
    return { result: 'cancelled', summary: 'Not started' };
  }
  if (steps.length === 0 && job.done.result === 'ok') {
    return { result: 'ok', summary: 'Completed' };
  }
  if (steps.length === 0) {
    return { result: job.done.result, summary: job.done.summary };
  }
  const guestCount = steps[0].count;
  const doneSteps = steps.filter(step => STEP_GOOD_RESULTS.includes(step.result));
  const cancelledSteps = steps.filter(step => step.result === 'cancelled');
  let phaseResult = 'failed';
  if (cancelledSteps.length > 0) {
    phaseResult = 'cancelled';
  } else if (doneSteps.length === guestCount) {
    phaseResult = 'ok';
  }
  const phaseSummary = `${doneSteps.length} of ${guestCount} ${GUEST_STAGE_NOUNS[stageKey]} completed`;
  return { result: phaseResult, summary: phaseSummary };
}

// A VM backup stage (vms or lxcs): { state, text, open, hidden }; hidden for external
// drives. While the VM backup runs, the phase running is working, one before it shows its
// outcome and one after it waits. A result stays on the line, the VMs backup stage keeping
// Start; with none, the VMs backup stage holds Start and the LXCs backup stage waits on it.
function guestStageState(wizard, stageKey, runningJob) {
  const flow = wizard.flow;
  const stage = flow.stage;
  const guestJob = wizard.lastGuestJob;
  const isFirstStage = stageKey === JOB_FIRST_STAGES.vms;
  if (wizard.backupType !== 'vms') {
    return { state: 'skipped', hidden: true };
  }
  if (runningJob === 'vms') {
    // a job asked for and not begun: the model still holds the one before
    if (flow.pending !== null) {
      if (isFirstStage) {
        return { state: 'working', text: '' };
      }
      return { state: 'waiting', text: '' };
    }
    const runningPhase = currentPhase(flow.job);
    const stagePhase = jobPhase(flow.job, STAGE_PHASES[stageKey]);
    const firstPhaseWaits = runningPhase === null && isFirstStage;
    if (firstPhaseWaits || (runningPhase !== null && runningPhase === stagePhase)) {
      return { state: 'working', text: '' };
    }
    if (stagePhase === null) {
      return { state: 'waiting', text: '' };
    }
    const phaseOutcome = guestPhaseOutcome(flow.job, stageKey);
    return { state: resultState(phaseOutcome.result), text: phaseOutcome.summary };
  }
  if (drivesUnknown(flow)) {
    return { state: 'waiting', text: '' };
  }
  // the result stays through a later eject, without Start while that runs
  if (guestJob !== null) {
    const phaseOutcome = guestPhaseOutcome(guestJob, stageKey);
    const canStartAgain = isFirstStage && stage !== 'running';
    return { state: resultState(phaseOutcome.result), text: phaseOutcome.summary, open: canStartAgain };
  }
  if (stage === 'running' || !isFirstStage) {
    return { state: 'waiting', text: '' };
  }
  return { state: 'open', text: '' };
}

// The eject stage: { state, text, open, hidden }; hidden for VMs/LXCs, which have nothing to
// do with the drives. An eject that left every drive locked is done, saying how many it
// ejected, until the result is cleared; one that left a drive unlocked (busy) stays red with
// Eject now.
function ejectState(wizard, runningJob, attachedCount) {
  const flow = wizard.flow;
  const jobRunning = flow.stage === 'running';
  const ejectDone = wizard.lastEjectDone;
  if (wizard.backupType === 'vms') {
    return { state: 'skipped', hidden: true };
  }
  if (runningJob === 'detach' || ejectingAfterBackup(flow, runningJob)) {
    return { state: 'working', text: '' };
  }
  if (drivesUnknown(flow)) {
    return { state: 'waiting', text: '' };
  }
  const ejectWasLastJob = ejectDone !== null && ejectDone.started === flow.job.started;
  if (attachedCount > 0 && !jobRunning) {
    if (ejectWasLastJob && ejectDone.result !== 'ok') {
      return { state: 'failed', text: ejectDone.summary, open: true };
    }
    // Unlock drives says how many are unlocked
    return { state: 'open', text: '' };
  }
  if (ejectDone !== null && attachedCount === 0 && !jobRunning) {
    return { state: resultState(ejectDone.result), text: ejectDone.summary };
  }
  return { state: 'waiting', text: '' };
}

// Starts the window over: the job on show's result leaves the gauge and the stages, as
// noteJob() no longer reads it, so the bar goes back to 0% and Attach drive(s) asks for the
// drives again. Draws nothing; the caller does.
function clearResult(wizard) {
  wizard.clearedStarted = wizard.flow.job.started;
  wizard.lastBackupDone = null;
  wizard.lastEjectDone = null;
  wizard.lastGuestJob = null;
  wizard.attachChecked = false;
  wizard.flow.forgetResult();
}

// true while the job on show's result is still to be cleared (clearResult())
function resultPending(wizard) {
  const job = wizard.flow.job;
  return job.done !== null && job.started !== wizard.clearedStarted;
}

// Clears the job on show's result once it has expired (RESULT_KEEP_MS after the job ended),
// and otherwise has the window drawn again when it does, as an idle window reads nothing.
function armResultExpiry(wizard) {
  const flow = wizard.flow;
  clearTimeout(wizard.expiryTimer);
  wizard.expiryTimer = null;
  if (!resultPending(wizard)) {
    return;
  }
  if (flow.resultExpired) {
    clearResult(wizard);
    return;
  }
  const msLeft = flow.resultExpiresAt - Date.now();
  wizard.expiryTimer = setTimeout(() => {
    if (App.backupWizard === wizard) {
      drawWizard(wizard);
    }
  }, msLeft);
}

// Starts the window over once a drive check (or any status read) finds every drive
// unplugged after an external drive job (unlock, backup or eject), saying so in the log.
// Once per job, and only from a status the host wrote after the job ended (not while a job
// runs, while its status settles, or while the drives are unknown).
function resetWhenUnplugged(wizard, driveCount) {
  const flow = wizard.flow;
  const job = flow.job;
  if (!resultPending(wizard) || !EXTERNAL_JOBS.includes(job.name)) {
    return;
  }
  const statusAfterJob = !drivesUnknown(flow) && flow.stage !== 'running' && !flow.statusBeforeJobEnd;
  if (driveCount > 0 || !statusAfterJob) {
    return;
  }
  clearResult(wizard);
  flow.addScanLine('--- Backup drive(s) unplugged ---');
}

// True once this run of the process has got past unlocking the drives: a drive backup or
// an eject runs, or one ended and its result has not been cleared.
function pastUnlock(wizard, runningJob) {
  const driveJobRuns = DRIVE_JOBS.includes(runningJob) || runningJob === 'detach';
  return driveJobRuns || wizard.lastBackupDone !== null || wizard.lastEjectDone !== null;
}

// Works out each stage's state: waiting, open (its controls), working, done, failed or
// skipped, its line of text, and whether it is hidden. Each fact is shown in one place: a
// working stage has no line, as the gauge names the phase over the bar, and the drives'
// counts are on the stage that changes them (connected on Attach, unlocked on Unlock).
function stageStates(wizard) {
  const flow = wizard.flow;
  const attachedCount = flow.poolsIn('attached').length;
  const lockedCount = flow.poolsIn('connected').length + flow.poolsIn('unmounted').length;
  const driveCount = attachedCount + lockedCount;
  armResultExpiry(wizard);
  resetWhenUnplugged(wizard, driveCount);
  noteJob(wizard);
  let runningJob = null;
  if (flow.stage === 'running') {
    runningJob = flow.runningJob;
  }
  const unlockPassed = pastUnlock(wizard, runningJob);
  // a scan that found no drive is forgotten once one is seen, so a drive gone later is
  // asked for afresh
  if (driveCount > 0) {
    wizard.attachChecked = false;
  }
  return {
    // always picked, so always done; the chips say which
    type: { state: 'done', text: '' },
    attach: attachState(wizard, driveCount, unlockPassed),
    unlock: unlockState(wizard, runningJob, attachedCount, lockedCount, unlockPassed),
    backup: backupState(wizard, runningJob, attachedCount),
    vms: guestStageState(wizard, 'vms', runningJob),
    lxcs: guestStageState(wizard, 'lxcs', runningJob),
    eject: ejectState(wizard, runningJob, attachedCount)
  };
}

// Draws the gauge and the stages: each node's state and line, and the open or working
// stages' bodies.
function drawWizard(wizard) {
  const flow = wizard.flow;
  const states = stageStates(wizard);
  drawGauge(wizard, states);
  // the stages on show, numbered in order; the last draws no line down
  const shownKeys = STAGES.map(([key]) => key).filter(key => states[key].hidden !== true);
  const lastShownKey = shownKeys[shownKeys.length - 1];
  STAGES.forEach(([key]) => {
    const stageState = states[key];
    const row = document.getElementById(`bkp__stage-${key}`);
    const stageNumber = shownKeys.indexOf(key) + 1;
    const nodeIcon = NODE_ICONS[stageState.state] || '';
    row.hidden = stageState.hidden === true;
    row.className = `bkp__stage is-${stageState.state}`;
    row.classList.toggle('is-last', key === lastShownKey);
    row.querySelector('.bkp__num').textContent = String(stageNumber);
    row.querySelector('.bkp__node-icon').className = `bkp__node-icon ${nodeIcon}`;
    document.getElementById(`bkp__sub-${key}`).textContent = stageState.text || '';
  });
  drawDriveSpace(wizard, states);
  drawStageBodies(wizard, states);
  STAGES.forEach(([key]) => {
    if (showsJobSteps(states, key)) {
      drawSteps(wizard, key);
    }
  });
  updateChoices(wizard);
  drawLog(wizard);
  const refreshText = document.getElementById(REFRESH_BUTTON.textId);
  const refreshSpinner = document.getElementById(REFRESH_BUTTON.spinnerId);
  showSpinner(refreshText, refreshSpinner, flow.refreshing);
}

// true when a stage is working on a job's phase, so its body lists the phase's steps (the
// attach stage works on a drive scan, which has none)
function showsJobSteps(states, stageKey) {
  return states[stageKey].state === 'working' && STAGE_PHASES[stageKey] !== undefined;
}

// Draws the stages' bodies (chips, check button, passphrase, Start, steps, Eject now),
// again only when a stage's state changes, so a passphrase being typed or a switch being
// dragged stays.
function drawStageBodies(wizard, states) {
  const attachedCount = wizard.flow.poolsIn('attached').length;
  const stateKeys = STAGES.map(([key]) => {
    let openFlag = 0;
    if (states[key].open) {
      openFlag = 1;
    }
    return `${key}:${states[key].state}:${openFlag}`;
  });
  const controlsKey = `${stateKeys.join(',')}:${wizard.backupType}:${attachedCount}`;
  if (controlsKey === wizard.drawnControls) {
    return;
  }
  wizard.drawnControls = controlsKey;
  dropEjectSwitch(wizard);
  STAGES.forEach(([key]) => {
    document.getElementById(`bkp__body-${key}`).textContent = '';
  });
  drawTypeChoice();
  const attachOpen = states.attach.state === 'open' || states.attach.open === true;
  if (attachOpen) {
    drawAttach(states.attach.state === 'done');
  }
  const unlockOpen = states.unlock.state === 'open' || states.unlock.open === true;
  if (unlockOpen) {
    drawUnlock(wizard);
  }
  const backupOpen = states.backup.state === 'open' || (states.backup.open && states.backup.state !== 'working');
  if (backupOpen) {
    drawBackupChoice(wizard);
  }
  const vmsOpen = states.vms.state === 'open' || (states.vms.open && states.vms.state !== 'working');
  if (vmsOpen) {
    document.getElementById('bkp__body-vms').innerHTML = startButtonTemplate();
  }
  STAGES.forEach(([key]) => {
    if (showsJobSteps(states, key)) {
      drawWorking(key);
    }
  });
  if (states.eject.state === 'open' || states.eject.open === true) {
    document.getElementById('bkp__body-eject').innerHTML = gridButtonTemplate({
      buttonId: 'bkp__eject', icon: 'fad fa-eject', label: 'Eject now', buttonClass: 'bkp__go'
    });
  }
}

// stage 1's chips: External drives and VMs/LXCs
function drawTypeChoice() {
  const chips = BACKUP_TYPES.map(([type, name, icon]) => gridButtonTemplate({
    buttonId: `bkp__type-${type}`, icon: icon, label: name, buttonClass: 'bkp__chip'
  })).join('');
  document.getElementById('bkp__body-type').innerHTML = `<div class="bkp__chips">${chips}</div>`;
}

// The attach stage's prompt and its check button, which looks for the drives: with none
// connected it moves on to Unlock drives once one is found; with drives connected
// (drivesConnected) it checks again for one plugged in or unplugged since.
function drawAttach(drivesConnected) {
  let promptText = 'Connect the backup drive(s), then continue';
  let checkIcon = 'fas fa-check';
  if (drivesConnected) {
    promptText = 'Plugged in or unplugged a drive? Check again';
    checkIcon = 'fad fa-search';
  }
  document.getElementById('bkp__body-attach').innerHTML = `
    <div class="bkp__row">
      <span class="bkp__prompt bkp__small">${promptText}</span>
      ${gridButtonTemplate({ buttonId: 'bkp__attach', icon: checkIcon, buttonClass: 'bkp__go bkp__go--icon' })}
    </div>`;
}

// Opens an unlocked drive's details in the wizard's place: the Disks window as that
// drive's view (disks.js), its last backup, space, mount point, pool health and SMART
// data. The wizard is hidden meanwhile, still reading; Back shows it again, and Close
// closes both, as does closing the wizard (closeBackupWizard()).
async function openDriveDetail(wizard, poolName) {
  const pool = wizard.flow.pools.find(flowPool => flowPool.name === poolName);
  if (pool === undefined || wizard.drivePressed) {
    return;
  }
  // a second press while the module loads opens nothing more
  wizard.drivePressed = true;
  const disksModule = await loadDriveDetail();
  wizard.drivePressed = false;
  if (disksModule === null || App.backupWizard !== wizard || App.disksWindow) {
    return;
  }
  // the view takes the wizard's size, so the window does not change size between them
  const frame = { width: wizard.win.offsetWidth, height: wizard.win.offsetHeight };
  wizard.win.style.display = 'none';
  wizard.driveDetailOpen = true;
  disksModule.openDisksWindow({
    frame: frame,
    backupPool: {
      name: pool.name,
      lastBackup: pool.lastBackup,
      shares: pool.shares,
      free: pool.free,
      size: pool.size
    },
    onBack: () => {
      wizard.driveDetailOpen = false;
      if (App.backupWizard === wizard) {
        wizard.win.style.display = '';
      }
    },
    onClose: () => {
      wizard.driveDetailOpen = false;
      if (App.backupWizard === wizard) {
        closeBackupWizard();
      }
    }
  });
}

// The unlock stage's passphrase box and button; Enter sends it too. The box takes the
// keyboard as it is drawn (the wizard opened on it, the drives found locked, a wrong
// passphrase), so the passphrase can be typed at once.
function drawUnlock(wizard) {
  const body = document.getElementById('bkp__body-unlock');
  body.innerHTML = `
    <div class="bkp__row">
      ${textBoxTemplate({ boxId: 'bkp__pass', type: 'password', placeholder: 'Passphrase', boxClass: 'bkp__pass' })}
      ${gridButtonTemplate({ buttonId: 'bkp__unlock', icon: 'fad fa-lock-open', buttonClass: 'bkp__go bkp__go--icon' })}
    </div>`;
  const passBox = document.getElementById('bkp__pass');
  passBox.addEventListener('keyup', keyEvent => {
    if (keyEvent.key === 'Enter') {
      unlockDrives(wizard);
    }
  });
  passBox.focus();
}

// the Start button of the drive backup and the VM backup
function startButtonTemplate() {
  return gridButtonTemplate({
    buttonId: 'bkp__start', icon: 'fad fa-play', label: 'Start', buttonClass: 'bkp__go'
  });
}

// The drive backup stage's controls: the Standard and Checksum chips and the Eject when
// finished switch (on to begin with), then Start.
function drawBackupChoice(wizard) {
  const body = document.getElementById('bkp__body-backup');
  const chips = DRIVE_BACKUPS.map(([action, name, icon]) => gridButtonTemplate({
    buttonId: `bkp__drive-${action}`, icon: icon, label: name, buttonClass: 'bkp__chip'
  })).join('');
  body.innerHTML = `
    <div class="bkp__chips">${chips}</div>
    <div class="bkp__switchrow"><span class="bkp__switchlabel bkp__small">Eject when finished</span><span id="bkp__switch"></span></div>
    ${startButtonTemplate()}`;
  wizard.ejectSwitch = new ToggleSwitch(document.getElementById('bkp__switch'), {
    id: 'bkp__eject-toggle',
    command: 'eject',
    checked: wizard.ejectAfter,
    width: '84px',
    height: '36px',
    onToggle: payload => {
      wizard.ejectAfter = payload.cmd === 'ejecton';
    }
  });
  wizard.ejectSwitch.activate();
}

// marks the picked chips; the type can be changed only while no job runs
function updateChoices(wizard) {
  const typeLocked = wizard.flow.stage === 'running';
  BACKUP_TYPES.forEach(([type]) => {
    const chip = document.getElementById(`bkp__type-${type}`);
    const picked = type === wizard.backupType;
    chip.classList.toggle('is-picked', picked);
    chip.disabled = typeLocked && !picked;
  });
  DRIVE_BACKUPS.forEach(([action]) => {
    const chip = document.getElementById(`bkp__drive-${action}`);
    if (chip) {
      chip.classList.toggle('is-picked', action === wizard.driveBackup);
    }
  });
}

// a working stage's body: its step list and detail line, and Cancel for a backup (the
// drives', the VMs' or the LXCs')
function drawWorking(stageKey) {
  let cancelMarkup = '';
  if (CANCELLABLE_PHASES.includes(STAGE_PHASES[stageKey])) {
    cancelMarkup = gridButtonTemplate({
      buttonId: 'bkp__cancel', icon: 'fad fa-ban', label: 'Cancel', buttonClass: 'bkp__go bkp__go--danger'
    });
  }
  document.getElementById(`bkp__body-${stageKey}`).innerHTML = `
    <div id="bkp__steps-${stageKey}"></div>
    <div class="bkp__total bkp__small bkp__muted" id="bkp__total-${stageKey}"></div>
    ${cancelMarkup}`;
}

// a result's colour class: ok green, warn and cancelled yellow, anything else red
function resultClass(result) {
  if (result === 'ok') {
    return 'bkp__good';
  }
  if (result === 'warn' || result === 'cancelled') {
    return 'bkp__warn';
  }
  return 'bkp__bad';
}

// One unlocked drive's space: its icon and name, a button opening its details
// (openDriveDetail(), its pool's name in data-pool), "1.2 TB free of 3.6 TB" and a bar
// of the space in use under them, yellow while less than LOW_SPACE_FRACTION of it is
// free. A drive whose space the host has not read yet (free null) shows
// CALCULATING_SPACE_TEXT over an empty bar.
// driveSpaceRow({ name: 'hdd4tb-03', free: 1319413953331, size: 3985729650688 }, 0)
function driveSpaceRow(pool, rowIndex) {
  const row = makeElement('div', 'bkp__drive bkp__small',
    `<button class="bkp__drive-link" id="${DRIVE_DETAIL_PREFIX}${rowIndex}">
       <i class="fad fa-hdd"></i><span class="bkp__drive-name"></span>
     </button>
     <span class="bkp__drive-free"></span>
     <div class="bkp__drive-bar"><div class="bkp__drive-used"></div></div>`);
  const link = row.querySelector('.bkp__drive-link');
  link.dataset.pool = pool.name;
  link.title = `${pool.name}: details`;
  row.querySelector('.bkp__drive-name').textContent = pool.name;
  const freeCell = row.querySelector('.bkp__drive-free');
  if (pool.free === null) {
    freeCell.textContent = CALCULATING_SPACE_TEXT;
    row.classList.add('is-calculating');
    return row;
  }
  const usedBytes = pool.size - pool.free;
  const usedFraction = usedBytes / pool.size;
  const usedPercent = usedFraction * 100;
  const freeFraction = pool.free / pool.size;
  freeCell.textContent = `${sizeText(pool.free)} free of ${sizeText(pool.size)}`;
  row.querySelector('.bkp__drive-used').style.width = `${usedPercent.toFixed(1)}%`;
  row.classList.toggle('is-low', freeFraction < LOW_SPACE_FRACTION);
  return row;
}

// true when a pool's free space and size are known: { free: 1319413953331, size: 3985729650688 }
function hasSpaceReading(pool) {
  return typeof pool.free === 'number' && typeof pool.size === 'number' && pool.size > 0;
}

// Lists each unlocked drive's free space under the unlock stage's line while the stage
// lists it (listSpace). A drive the host has not read the space of yet, as an unlock shows its result
// before the host writes the drives' state, says it is calculating while the host is busy
// writing it (hostBusy(), given up on after SETTLE_WAIT_MS), and is left out after that.
function drawDriveSpace(wizard, states) {
  const flow = wizard.flow;
  const driveList = document.getElementById('bkp__drives-unlock');
  let rows = [];
  if (states.unlock.listSpace === true) {
    const spaceComing = flow.hostBusy();
    flow.poolsIn('attached').forEach(pool => {
      if (hasSpaceReading(pool)) {
        rows.push({ name: pool.name, free: pool.free, size: pool.size });
      } else if (spaceComing) {
        rows.push({ name: pool.name, free: null, size: null });
      }
    });
  }
  // built again only when what the rows show changed, as the wizard is drawn every second
  // while a job runs
  const spaceKey = JSON.stringify(rows.map(row => [row.name, row.free, row.size]));
  if (driveList.drawnKey === spaceKey) {
    return;
  }
  driveList.replaceChildren(...rows.map((row, rowIndex) => driveSpaceRow(row, rowIndex)));
  driveList.drawnKey = spaceKey;
}

// One step's row: a spinner or its result's icon, its name, and its percent while it
// runs or, on the unlock and eject stages, the drive's outcome once it ends (a backup's
// steps have none).
function stepRow(phase, stageKey, step) {
  let icon = '<span class="btn-spinner bkp__spinner"></span>';
  if (step.result) {
    icon = `<i class="${STEP_RESULT_ICONS[step.result]} ${resultClass(step.result)}"></i>`;
  }
  const row = makeElement('div', 'bkp__step bkp__small',
    `${icon}<span class="bkp__step-name"></span><span class="bkp__step-pct"></span>`);
  const percentCell = row.querySelector('.bkp__step-pct');
  row.querySelector('.bkp__step-name').textContent = stepLabel(step);
  const outcome = phase.pools[step.group];
  if (step.result === null && step.percent !== null) {
    percentCell.textContent = `${step.percent}%`;
  } else if (step.result !== null && stageKey !== 'backup' && outcome) {
    percentCell.textContent = POOL_OUTCOME_TEXT[outcome] || outcome;
    let outcomeClass = 'bkp__bad';
    if (POOL_OUTCOME_GOOD.includes(outcome)) {
      outcomeClass = 'bkp__good';
    }
    percentCell.classList.add(outcomeClass);
  }
  return row;
}

// Draws a working stage's step rows and the transfer detail under them. The body (and
// its Cancel) is drawn by drawStageBodies(); only the rows are drawn again here.
function drawSteps(wizard, stageKey) {
  const flow = wizard.flow;
  const stepList = document.getElementById(`bkp__steps-${stageKey}`);
  if (!stepList) {
    return;
  }
  // a job asked for and not begun has no steps yet; the model still holds the one before
  const phase = jobPhase(flow.job, STAGE_PHASES[stageKey]);
  let steps = [];
  if (phase !== null && flow.pending === null) {
    steps = phase.steps.filter(step => step);
  }
  // the rows are built again only when what they show changed, as the wizard is drawn
  // every second while a job runs; a list drawn anew (drawWorking()) has no key yet
  const stepsKey = JSON.stringify(steps.map(step => [
    stepLabel(step), step.result, step.percent, phase.pools[step.group]
  ]));
  if (stepList.drawnKey !== stepsKey) {
    stepList.replaceChildren(...steps.map(step => stepRow(phase, stageKey, step)));
    stepList.drawnKey = stepsKey;
  }
  document.getElementById(`bkp__total-${stageKey}`).textContent = flow.progressDetail;
  const cancelButton = document.getElementById('bkp__cancel');
  if (cancelButton) {
    cancelButton.disabled = !flow.canCancel;
  }
}

// Shows the log in the line's and the gauge's place, filling the window at the height it
// had (the info button), or puts them back (Back); the title says which is shown.
function showLogView(wizard, shown) {
  if (shown) {
    const windowHeight = wizard.win.offsetHeight;
    wizard.win.style.height = `${windowHeight}px`;
  } else {
    wizard.win.style.height = '';
  }
  wizard.showLog = shown;
  wizard.win.classList.toggle(LOG_VIEW_CLASS, shown);
  const title = document.getElementById('bkp__title');
  if (shown) {
    setWindowTitle(title, LOG_TITLE, LOG_ICON);
  } else {
    setWindowTitle(title, WIZARD_TITLE, WIZARD_ICON);
  }
  drawLog(wizard);
}

// The job's log, in the window's place while it is shown (showLogView()), kept on its
// newest line unless scrolled up.
function drawLog(wizard) {
  const logSlot = document.getElementById('bkp__logslot');
  if (!wizard.showLog) {
    logSlot.textContent = '';
    return;
  }
  let logBox = document.getElementById('bkp__logbox');
  if (!logBox) {
    logSlot.innerHTML = `<div class="popup-ctn bkp__logwrap"><textarea readonly spellcheck="false" class="console-logbox bkp__logbox scroll-bar-style" id="bkp__logbox"></textarea></div>`;
    logBox = document.getElementById('bkp__logbox');
  }
  // a read that brought no line draws nothing, as the wizard is drawn every second
  const job = wizard.flow.job;
  const drawnLog = wizard.drawnLog;
  const sameLog = drawnLog !== null && drawnLog.box === logBox && drawnLog.job === job;
  if (sameLog && drawnLog.linesAdded === job.linesAdded) {
    return;
  }
  const scrolledTo = logBox.scrollTop + logBox.clientHeight;
  const atEnd = scrolledTo >= logBox.scrollHeight - 4;
  // Only the new lines are added while the box holds all the rest; once the model has
  // trimmed its oldest lines the box is drawn again, so it holds what the model holds.
  const nothingTrimmed = job.linesAdded <= MAX_JOB_LINES;
  if (sameLog && nothingTrimmed) {
    const newLineCount = job.linesAdded - drawnLog.linesAdded;
    const firstNewLine = job.lines.length - newLineCount;
    const newText = job.lines.slice(firstNewLine).join('\n');
    if (logBox.value === '') {
      logBox.value = newText;
    } else {
      logBox.value += `\n${newText}`;
    }
  } else {
    logBox.value = wizard.flow.logText;
  }
  wizard.drawnLog = { box: logBox, job: job, linesAdded: job.linesAdded };
  if (atEnd) {
    logBox.scrollTop = logBox.scrollHeight;
  }
}

//// actions ////

// sends the passphrase
function unlockDrives(wizard) {
  const passBox = document.getElementById('bkp__pass');
  if (!passBox || passBox.value === '') {
    return;
  }
  const passphrase = passBox.value;
  passBox.value = '';
  wizard.flow.acknowledge();
  wizard.flow.unlock(passphrase);
}

// starts the backup picked: a VM backup, or the drive backup with the eject switch
function startBackup(wizard) {
  let backupAction = wizard.driveBackup;
  if (wizard.backupType === 'vms') {
    backupAction = 'vms';
  }
  wizard.lastBackupDone = null;
  wizard.lastEjectDone = null;
  wizard.lastGuestJob = null;
  wizard.flow.acknowledge();
  wizard.flow.backup(backupAction, wizard.ejectAfter);
}

// takes down the eject switch with its stage's body
function dropEjectSwitch(wizard) {
  if (wizard.ejectSwitch) {
    wizard.ejectSwitch.destroy();
    wizard.ejectSwitch = null;
  }
}

// One handler for the window's buttons.
function pressButton(wizard, button) {
  const flow = wizard.flow;
  if (button.id.startsWith('bkp__type-')) {
    // another type starts the window over, on the line and on the gauge
    const pickedType = button.id.replace('bkp__type-', '');
    if (pickedType !== wizard.backupType) {
      clearResult(wizard);
      wizard.backupType = pickedType;
    }
    drawWizard(wizard);
    return;
  }
  if (button.id.startsWith(DRIVE_DETAIL_PREFIX)) {
    openDriveDetail(wizard, button.dataset.pool);
    return;
  }
  if (button.id.startsWith('bkp__drive-')) {
    wizard.driveBackup = button.id.replace('bkp__drive-', '');
    updateChoices(wizard);
    return;
  }
  switch (button.id) {
    case 'bkp__back':
      // from the log, back to the line and the gauge; else out of the wizard
      if (wizard.showLog) {
        showLogView(wizard, false);
        break;
      }
      closeBackupWizard();
      if (wizard.onBack) {
        wizard.onBack();
      }
      break;
    case 'bkp__log':
      showLogView(wizard, true);
      break;
    case 'bkp__refresh':
      flow.refresh();
      break;
    case 'bkp__attach':
      // the window starts over and the host looks for the drives: one connected moves on to
      // Unlock drives
      clearResult(wizard);
      wizard.attachChecked = true;
      flow.rescanDrives();
      break;
    case 'bkp__unlock':
      unlockDrives(wizard);
      break;
    case 'bkp__start':
      startBackup(wizard);
      break;
    case 'bkp__cancel':
      flow.cancel();
      break;
    case 'bkp__eject':
      flow.acknowledge();
      flow.eject();
      break;
  }
}
