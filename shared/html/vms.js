// Automate - VMs window (Server > Options > VMs), titled Virtual Machines: one tile per
// Proxmox guest, three to a row, so the window is as tall as the guests the host exposes
// (exposedGuests in vm-control.sh). A tile shows the guest's icon (VM or LXC), its
// state's indicator (the LAN Scanner's: blue SSH once SSH answers on port 22, green once
// a ping answers for a guest the host checks by ping (pingTestOnlyGuests in
// vm-control.sh), a yellow ring turning while a job runs, a yellow ! while it runs and
// does not answer, a grey ring while stopped), its name, a line of state and a switch
// across its foot (on starts it, off shuts it down). A reboot-only guest
// (rebootOnlyGuests in the host's vm-control.sh) has a Reboot button there instead, which
// asks first (Yes / No) over the window. Until the first read lands, a gauge in the
// tiles' place (the backup wizard's) shows how the read is going.
// Everything comes from Proxmox through the API's /api/vms routes (nodeapi/vms.js), which
// ask the host's vm-control.sh for a new status on each read: when the window opens,
// after an action, on Refresh, and every POLL_MS while it is open, each read turning
// Refresh's spinner until it lands. The POLL_MS reads stop while the page's activity
// timer has run out (pauseVmsRefresh(), resumeVmsRefresh(), called from main.js). A start or reboot
// counts as done once the guest's SSH (or its ping) answers; a job goes on when the
// window closes.
// Loaded on demand by server.js; App.vmsWindow while open.

import { promptWindow, onButtons, gridButtonTemplate, closeButtonTemplate,
  showSpinner, apiURL, windowTitleTemplate, makeElement, uptimeText } from './utils.js';
import { removeDropdowns, spinnerIds } from './dropdowns.js';
import { HttpError, reportError, reportException, showPopup } from './error.js';
import ToggleSwitch from './switch.js';

//// settings ////

const VMS_ROUTE = 'api/vms';
const WINDOW_ID = 'vms__prompt';
const WINDOW_ICON = 'fad fa-cubes';
const WINDOW_TITLE = 'Virtual Machines';
// how long after a read lands the next one is asked for
const POLL_MS = 5000;
// an action asked for whose job the host has not begun this long after is given up on
const PENDING_WAIT_MS = 20000;
// a job's failure stays on its tile this long after it ended (host time)
const RECENT_OUTCOME_MS = 10 * 60 * 1000;
const REFRESH_BUTTON = spinnerIds('vms__refresh');
// the tile's switch, its size: across the tile's inside (vms.css: a 128px tile less its
// 8px padding and 1px border each side); a reboot-only guest's Reboot is as tall
// (--vms-control-height in vms.css). In px, as the switch moves its handle by the width.
const SWITCH_WIDTH = '108px';
const SWITCH_HEIGHT = '45px';

// The loading gauge, in the tiles' place until the first read lands: the bar fills
// towards LOAD_WAIT_PERCENT while the host writes the guests' status, a read of about
// LOAD_EXPECTED_MS filling two thirds of that, moved every LOAD_TICK_MS
const LOAD_WAIT_PERCENT = 90;
const LOAD_EXPECTED_MS = 2500;
const LOAD_TICK_MS = 200;
// a read still waiting this long says Proxmox is slow (the API gives up at 10 s)
const LOAD_SLOW_MS = 5000;
// how long the full bar shows before the tiles take its place
const LOAD_DONE_MS = 400;
// each loading state's icon, word and line under the bar; <count> is the guests' count
// and <seconds> the time to the next read
const LOAD_STATES = {
  asking:  { icon: 'fad fa-cubes', word: 'Loading', line: 'Requesting the VMs list' },
  slow:    { icon: 'fad fa-hourglass-half', word: 'Loading', line: 'System is slow to answer' },
  drawing: { icon: 'fad fa-cubes', word: 'Loading', line: 'Loading <count> VMs' },
  empty:   { icon: 'fad fa-ban', word: 'No guests', line: 'The server exposes no VMs' },
  offline: { icon: 'fad fa-wifi-slash', word: 'No answer', line: 'Trying again every <seconds> s' }
};
// the bar's colour per state, for the ones not in the theme colour
const LOAD_BAR_CLASSES = {
  empty: 'is-warn',
  offline: 'is-failed'
};
// the reboot prompt's ids
const CONFIRM_YES_ID = 'vms__confirm-yes';
const CONFIRM_NO_ID = 'vms__confirm-no';

// each guest type's icon and name on its tile
const GUEST_TYPES = {
  qemu: { icon: 'fad fa-desktop', name: 'VM' },
  lxc:  { icon: 'fad fa-cube', name: 'LXC' }
};
// each check's name in the tile's lines: how the host tells a running guest is up
const CHECK_NAMES = {
  ssh: 'SSH',
  ping: 'ping'
};
// what a job is doing, on its tile, per action and phase; <check> is the
// guest's check's name (CHECK_NAMES)
const JOB_WORDS = {
  start:    { starting: 'Starting', booting: 'Waiting for <check>' },
  reboot:   { rebooting: 'Rebooting', booting: 'Waiting for <check>' },
  shutdown: { stopping: 'Shutting down' },
  stop:     { stopping: 'Force stopping' }
};
// each action's word before its job has a phase (asked for, not yet begun)
const ACTION_WORDS = {
  start: 'Starting',
  reboot: 'Rebooting',
  shutdown: 'Shutting down',
  stop: 'Force stopping'
};
// a job's outcome on its tile while recent, for the ones that went wrong; <check> and
// <action> are the guest's check's name and the job's action
const OUTCOME_WORDS = {
  noanswer: 'No <check> after <action>',
  timeout: 'Shutdown timed out',
  failed: 'failed',
  interrupted: 'interrupted'
};

//// API ////

// Sends one request to the VM routes and answers its JSON, or throws HttpError.
// vmsRequest('GET', 'status') -> { updated, guests }
// vmsRequest('POST', 'start/105') -> { result: 'started', ... }
async function vmsRequest(method, routePath) {
  const response = await fetch(apiURL(`${VMS_ROUTE}/${routePath}`), { method: method, cache: 'no-store' });
  const answerText = await response.text();
  if (!response.ok) {
    throw new HttpError(response.status, answerText);
  }
  return JSON.parse(answerText);
}

//// text ////

// a guest's check's name: { check: 'ping' } -> 'ping'
function checkName(guest) {
  return CHECK_NAMES[guest.check] || CHECK_NAMES.ssh;
}

// A line of JOB_WORDS or OUTCOME_WORDS with the guest's check and the action in place:
// ('No <check> after <action>', { check: 'ssh' }, 'reboot') -> 'No SSH after reboot'
function filledWords(words, guest, action) {
  const withCheck = words.replace('<check>', checkName(guest));
  return withCheck.replace('<action>', action);
}

// the first letter in capitals: 'paused' -> 'Paused'
function capitalized(text) {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

//// guest state ////

// What a guest's tile shows, from its status, the action this window asked for and has
// not seen begin (pending, or null), and the host's time now (status.updated):
// { tone, indicator, line, switchOn, locked }
// tone: '' (up), is-busy, is-warn or is-off; indicator: ssh (up by SSH), ping (up by
// ping), busy, warn or off; line the tile's line of state; switchOn where the switch
// stands; locked while the switch and Reboot take no presses.
function guestLook(guest, pending, hostNow) {
  const look = { tone: '', indicator: 'ssh', line: '', switchOn: false, locked: false };
  const job = guest.job;
  const jobRunning = job !== null && job.running;
  if (pending !== null || jobRunning) {
    let action = '';
    let busyWord = '';
    if (pending !== null) {
      action = pending.action;
      busyWord = ACTION_WORDS[action];
    } else {
      action = job.action;
      const phaseWords = JOB_WORDS[action] || {};
      busyWord = phaseWords[job.phase] || ACTION_WORDS[action] || 'Busy';
      busyWord = filledWords(busyWord, guest, action);
    }
    look.tone = 'is-busy';
    look.indicator = 'busy';
    look.line = `${busyWord}...`;
    look.switchOn = action === 'start' || action === 'reboot';
    look.locked = true;
    return look;
  }
  if (guest.pveLock !== null) {
    look.tone = 'is-busy';
    look.indicator = 'busy';
    look.line = `Locked: ${guest.pveLock}`;
    look.switchOn = guest.status === 'running';
    look.locked = true;
    return look;
  }
  const recentFailure = recentFailureText(guest, hostNow);
  if (guest.status === 'stopped') {
    look.tone = 'is-off';
    look.indicator = 'off';
    look.line = 'Stopped';
    if (recentFailure !== null) {
      look.line = recentFailure;
      look.tone = 'is-off is-warn';
    }
    return look;
  }
  look.switchOn = true;
  if (guest.status !== 'running') {
    look.tone = 'is-warn';
    look.indicator = 'warn';
    look.line = capitalized(guest.status);
    return look;
  }
  if (guest.answered !== true) {
    look.tone = 'is-warn';
    look.indicator = 'warn';
    look.line = recentFailure || `Running, no ${checkName(guest)}`;
    return look;
  }
  if (guest.check === 'ping') {
    look.indicator = 'ping';
  }
  look.line = `Up ${uptimeText(guest.uptime || 0)}`;
  if (recentFailure !== null) {
    look.tone = 'is-warn';
    look.line = recentFailure;
  }
  return look;
}

// A guest's last job's failure while it is recent (RECENT_OUTCOME_MS), as its tile's
// line: a timed out shutdown -> 'Shutdown timed out', a failed reboot -> 'Reboot failed',
// a start whose SSH never answered -> 'No SSH after start'; null for a job that went
// well, an old one, or none.
function recentFailureText(guest, hostNow) {
  const job = guest.job;
  if (job === null || job.running || job.outcome === null) {
    return null;
  }
  const outcomeWord = OUTCOME_WORDS[job.outcome];
  if (!outcomeWord || job.phaseSince === null) {
    return null;
  }
  const outcomeAge = hostNow - job.phaseSince;
  if (outcomeAge > RECENT_OUTCOME_MS) {
    return null;
  }
  if (job.outcome === 'failed' || job.outcome === 'interrupted') {
    return `${capitalized(job.action)} ${outcomeWord}`;
  }
  return filledWords(outcomeWord, guest, job.action);
}

// The action on a guest that the host has not begun yet, or null: one whose request is
// on its way, or one asked for whose job has not begun. One whose job has begun (started
// at or after it was asked for) is dropped, and one that waited PENDING_WAIT_MS is given
// up on as an exception.
// settlePending(vmsWin, guest) -> { action: 'start', requested, asked } or null
function settlePending(vmsWin, guest) {
  if (vmsWin.sending.has(guest.id)) {
    return { action: vmsWin.sending.get(guest.id) };
  }
  const pending = vmsWin.pending.get(guest.id);
  if (!pending) {
    return null;
  }
  const job = guest.job;
  const jobBegun = job !== null && job.started !== null && job.started >= pending.requested;
  if (jobBegun) {
    vmsWin.pending.delete(guest.id);
    return null;
  }
  const waitedMs = Date.now() - pending.asked;
  if (waitedMs > PENDING_WAIT_MS) {
    vmsWin.pending.delete(guest.id);
    reportException(`waiting for the ${pending.action} of ${guest.name}`,
      `The server did not begin the ${pending.action} within ${PENDING_WAIT_MS / 1000} s.`);
    return null;
  }
  return pending;
}

//// markup ////

// a guest's tile, its parts filled in by drawTile()
function tileTemplate(guest) {
  const guestType = GUEST_TYPES[guest.type] || { icon: 'fad fa-server', name: guest.type };
  let controls = `<span class="vms__switch" id="vms__switch-${guest.id}"></span>`;
  if (guest.rebootOnly) {
    controls = gridButtonTemplate({
      buttonId: `vms__reboot-${guest.id}`,
      icon: 'fad fa-redo',
      label: 'Reboot',
      buttonClass: 'vms__reboot'
    });
  }
  let lockIcon = '';
  if (guest.rebootOnly) {
    lockIcon = ' <i class="fas fa-lock vms__tile-lock" title="Reboot only"></i>';
  }
  return `
    <div class="vms__tile" id="vms__tile-${guest.id}">
      <div class="vms__tile-top">
        <i class="${guestType.icon} vms__tile-icon"></i>
        <span class="vms__tile-kind">${guestType.name} ${guest.id}</span>
        <span class="vms__ind" id="vms__ind-${guest.id}"></span>
      </div>
      <div class="vms__tile-name"><span class="vms__tile-name-text"></span>${lockIcon}</div>
      <div class="vms__tile-sub">
        <span class="vms__tile-line" id="vms__line-${guest.id}"></span>
      </div>
      <div class="vms__tile-controls">${controls}</div>
    </div>`;
}

// the indicator's inside: SSH in white, or a ! for a running guest that does not answer
const INDICATOR_TEXT = {
  ssh: '<span class="vms__ind-text">SSH</span>',
  ping: '',
  warn: '<i class="fas fa-exclamation"></i>',
  busy: '',
  off: ''
};

//// window ////

// Opens the window and starts reading the guests. actions.onBack is its Back (server.js:
// the options window's main panel): openVmsWindow({ onBack }).
export function openVmsWindow(actions = {}) {
  if (App.vmsWindow) {
    return;
  }
  removeDropdowns();
  const win = promptWindow(WINDOW_ID, `
    ${windowTitleTemplate({ icon: WINDOW_ICON, text: WINDOW_TITLE })}
    <div class="vms__gauge" id="vms__gauge">
      <div class="vms__gauge-head">
        <i id="vms__gauge-icon"></i>
        <span class="vms__gauge-big" id="vms__gauge-big"></span>
      </div>
      <div class="progress_grid"><div class="bar_progress" id="vms__bar"></div></div>
      <div class="vms__gauge-small" id="vms__gauge-small"></div>
    </div>
    <div class="vms__tiles" id="vms__tiles"></div>
    <div class="vms__actions">
      ${closeButtonTemplate({ buttonId: 'vms__close', onClose: () => closeVmsWindow(), buttonClass: 'vms__action' })}
      ${gridButtonTemplate({ buttonId: 'vms__back', icon: 'fad fa-arrow-left', buttonClass: 'vms__action' })}
      ${gridButtonTemplate({
        buttonId: 'vms__refresh',
        icon: 'fad fa-sync-alt',
        buttonClass: 'vms__action',
        ...REFRESH_BUTTON,
        iconSpinner: true
      })}
    </div>
  `);
  const vmsWin = {
    win: win,
    onBack: actions.onBack,
    tiles: document.getElementById('vms__tiles'),
    gauge: document.getElementById('vms__gauge'),
    // the gauge stands in the tiles' place (until the first read with guests lands)
    gaugeShown: true,
    // the gauge's bar timer while a first read waits, and when that read began
    loadTimer: null,
    loadStarted: 0,
    // the reboot prompt's No while it is shown, else null
    confirmCancel: null,
    refreshText: document.getElementById(REFRESH_BUTTON.textId),
    refreshSpinner: document.getElementById(REFRESH_BUTTON.spinnerId),
    // the last status read, or null
    status: null,
    // the API did not answer the last read
    offline: false,
    // the guests the tiles were drawn for ("100|qemu|router|reboot ..."), so they are
    // drawn again only when Proxmox's guests change
    drawnGuests: '',
    // each guest's switch, by id
    switches: new Map(),
    // the actions asked for and not yet seen begin, by guest id: { action, requested, asked }
    pending: new Map(),
    // the action whose request is on its way, by guest id
    sending: new Map(),
    // the next read's timer, a read under way, and whether one was asked for meanwhile
    pollTimer: null,
    reading: false,
    readAgain: false,
    // the page went idle: no POLL_MS reads until it is used again
    paused: false,
    closed: false
  };
  App.vmsWindow = vmsWin;
  vmsWin.tiles.style.display = 'none';
  onButtons(win, button => pressButton(vmsWin, button));
  readStatus(vmsWin);
}

// Closes the window; a running job goes on on the server.
export function closeVmsWindow() {
  const vmsWin = App.vmsWindow;
  if (!vmsWin) {
    return;
  }
  App.vmsWindow = null;
  vmsWin.closed = true;
  if (vmsWin.confirmCancel) {
    vmsWin.confirmCancel();
  }
  clearTimeout(vmsWin.pollTimer);
  stopLoadTimer(vmsWin);
  dropSwitches(vmsWin);
  vmsWin.win.remove();
}

// destroys the tiles' switches, which own pointer listeners
function dropSwitches(vmsWin) {
  vmsWin.switches.forEach(toggleSwitch => toggleSwitch.destroy());
  vmsWin.switches.clear();
}

// Reads the guests now and draws them, then reads again POLL_MS after unless the page has
// gone idle; a read asked for while one is under way follows it at once. Refresh's spinner turns while it reads, and
// the gauge follows the read until the first one lands.
async function readStatus(vmsWin) {
  clearTimeout(vmsWin.pollTimer);
  if (vmsWin.reading) {
    vmsWin.readAgain = true;
    return;
  }
  vmsWin.reading = true;
  showSpinner(vmsWin.refreshText, vmsWin.refreshSpinner, true);
  if (vmsWin.status === null) {
    startLoadTimer(vmsWin);
  }
  try {
    vmsWin.status = await vmsRequest('GET', 'status');
    vmsWin.offline = false;
  } catch (error) {
    if (!vmsWin.offline && !vmsWin.closed) {
      reportError('reading the virtual machines', error);
    }
    vmsWin.offline = true;
  }
  vmsWin.reading = false;
  if (vmsWin.closed) {
    return;
  }
  stopLoadTimer(vmsWin);
  showSpinner(vmsWin.refreshText, vmsWin.refreshSpinner, false);
  drawGaugeAfterRead(vmsWin);
  drawWindow(vmsWin);
  if (vmsWin.readAgain) {
    vmsWin.readAgain = false;
    readStatus(vmsWin);
    return;
  }
  if (vmsWin.paused) {
    return;
  }
  vmsWin.pollTimer = setTimeout(() => readStatus(vmsWin), POLL_MS);
}

// The page's activity timer ran out: stops reading until the page is used again. A read
// under way still lands, and books no next one.
export function pauseVmsRefresh() {
  const vmsWin = App.vmsWindow;
  if (!vmsWin) {
    return;
  }
  vmsWin.paused = true;
  clearTimeout(vmsWin.pollTimer);
  vmsWin.pollTimer = null;
}

// The page is used again (every click comes here): reads at once if reading was paused,
// then every POLL_MS again. While reading is not paused, does nothing.
export function resumeVmsRefresh() {
  const vmsWin = App.vmsWindow;
  if (!vmsWin || !vmsWin.paused) {
    return;
  }
  vmsWin.paused = false;
  readStatus(vmsWin);
}

//// loading gauge ////

// Draws the gauge: a LOAD_STATES state's icon, word and line, and the bar at a percent.
// drawGauge(vmsWin, 'drawing', 100, { count: 8 })
function drawGauge(vmsWin, stateName, percent, fill = {}) {
  const loadState = LOAD_STATES[stateName];
  let line = loadState.line;
  line = line.replace('<count>', fill.count);
  line = line.replace('<seconds>', fill.seconds);
  let gaugeClass = 'vms__gauge';
  if (LOAD_BAR_CLASSES[stateName]) {
    gaugeClass = `${gaugeClass} ${LOAD_BAR_CLASSES[stateName]}`;
  }
  vmsWin.gauge.className = gaugeClass;
  document.getElementById('vms__gauge-icon').className = loadState.icon;
  document.getElementById('vms__gauge-big').textContent = loadState.word;
  document.getElementById('vms__gauge-small').textContent = line;
  document.getElementById('vms__bar').style.width = `${percent}%`;
}

// The bar's percent while a read waits on the host, rising ever slower towards
// LOAD_WAIT_PERCENT: 0 ms -> 0, LOAD_EXPECTED_MS -> 57, 3 x that -> 86.
function waitingPercent(elapsedMs) {
  const expectedShare = elapsedMs / LOAD_EXPECTED_MS;
  const filledShare = 1 - Math.exp(-expectedShare);
  const percent = LOAD_WAIT_PERCENT * filledShare;
  return Math.round(percent);
}

// Starts the gauge on a read that will draw the first tiles: the bar from empty, moved
// every LOAD_TICK_MS, saying Proxmox is slow once it has waited LOAD_SLOW_MS.
function startLoadTimer(vmsWin) {
  stopLoadTimer(vmsWin);
  vmsWin.loadStarted = Date.now();
  drawGauge(vmsWin, 'asking', 0);
  vmsWin.loadTimer = setInterval(() => {
    const elapsedMs = Date.now() - vmsWin.loadStarted;
    let stateName = 'asking';
    if (elapsedMs >= LOAD_SLOW_MS) {
      stateName = 'slow';
    }
    drawGauge(vmsWin, stateName, waitingPercent(elapsedMs));
  }, LOAD_TICK_MS);
}

// stops moving the gauge's bar
function stopLoadTimer(vmsWin) {
  clearInterval(vmsWin.loadTimer);
  vmsWin.loadTimer = null;
}

// After a read, while the gauge stands in the tiles' place: no answer yet (trying again
// at the next read), no guests, or the guests drawing, the full bar showing LOAD_DONE_MS
// before the tiles take its place.
function drawGaugeAfterRead(vmsWin) {
  if (!vmsWin.gaugeShown) {
    return;
  }
  const status = vmsWin.status;
  if (status === null) {
    drawGauge(vmsWin, 'offline', 100, { seconds: POLL_MS / 1000 });
    return;
  }
  const guestCount = status.guests.length;
  if (guestCount === 0) {
    drawGauge(vmsWin, 'empty', 100);
    return;
  }
  drawGauge(vmsWin, 'drawing', 100, { count: guestCount });
  vmsWin.gaugeShown = false;
  setTimeout(() => {
    if (vmsWin.closed) {
      return;
    }
    vmsWin.gauge.style.display = 'none';
    vmsWin.tiles.style.display = '';
  }, LOAD_DONE_MS);
}

//// drawing ////

// Draws the tiles from the last status: again when Proxmox's guests changed, else each
// one's parts in place, so a switch being dragged is left alone.
function drawWindow(vmsWin) {
  const status = vmsWin.status;
  if (status === null) {
    return;
  }
  const guestsKey = status.guests.map(guest =>
    [guest.id, guest.type, guest.name, guest.rebootOnly].join('|')).join(' ');
  if (guestsKey !== vmsWin.drawnGuests) {
    dropSwitches(vmsWin);
    vmsWin.tiles.innerHTML = status.guests.map(guest => tileTemplate(guest)).join('');
    status.guests.forEach(guest => addSwitch(vmsWin, guest));
    vmsWin.drawnGuests = guestsKey;
  }
  status.guests.forEach(guest => {
    const pending = settlePending(vmsWin, guest);
    const look = guestLook(guest, pending, status.updated);
    drawTile(vmsWin, guest, look);
  });
}

// puts a full guest's switch into its tile
function addSwitch(vmsWin, guest) {
  const slot = document.getElementById(`vms__switch-${guest.id}`);
  if (!slot) {
    return;
  }
  const toggleSwitch = new ToggleSwitch(slot, {
    id: `vms__toggle-${guest.id}`,
    command: '',
    checked: false,
    width: SWITCH_WIDTH,
    height: SWITCH_HEIGHT,
    onToggle: payload => {
      let action = 'shutdown';
      if (payload.cmd === 'on') {
        action = 'start';
      }
      askAction(vmsWin, guest.id, action);
    }
  });
  toggleSwitch.activate();
  vmsWin.switches.set(guest.id, toggleSwitch);
}

// Draws one tile's state: its tone, indicator, lines, switch and whether it takes presses.
function drawTile(vmsWin, guest, look) {
  const tile = document.getElementById(`vms__tile-${guest.id}`);
  if (!tile) {
    return;
  }
  const locked = look.locked || vmsWin.offline;
  tile.className = `vms__tile ${look.tone}`.trim();
  tile.querySelector('.vms__tile-name-text').textContent = guest.name;
  const indicator = document.getElementById(`vms__ind-${guest.id}`);
  indicator.className = `vms__ind vms__ind--${look.indicator}`;
  indicator.innerHTML = INDICATOR_TEXT[look.indicator];
  document.getElementById(`vms__line-${guest.id}`).textContent = look.line;
  const toggleSwitch = vmsWin.switches.get(guest.id);
  if (toggleSwitch) {
    // a switch being dragged is left where the finger has it
    if (!toggleSwitch.state.isDragging) {
      toggleSwitch.checkbox.checked = look.switchOn;
    }
    document.getElementById(`vms__switch-${guest.id}`).classList.toggle('is-locked', locked);
  }
  // a reboot-only guest's Reboot, which needs the guest running
  const rebootButton = document.getElementById(`vms__reboot-${guest.id}`);
  if (rebootButton) {
    const rebootLocked = locked || guest.status !== 'running';
    rebootButton.classList.toggle('is-disabled', rebootLocked);
  }
}

//// actions ////

// Asks the API to run an action on a guest: start, shutdown, reboot or stop. A refusal
// is shown as a notice and the tile drawn back; a start shows the tile busy until the
// host's job takes over (settlePending()).
async function askAction(vmsWin, guestId, action) {
  if (vmsWin.sending.has(guestId) || vmsWin.closed) {
    return;
  }
  vmsWin.sending.set(guestId, action);
  drawWindow(vmsWin);
  const asked = Date.now();
  let answer = null;
  try {
    answer = await vmsRequest('POST', `${action}/${guestId}`);
  } catch (error) {
    reportError(`asking for a ${action} of guest ${guestId}`, error);
  }
  vmsWin.sending.delete(guestId);
  if (vmsWin.closed) {
    return;
  }
  if (answer !== null && answer.result === 'started') {
    vmsWin.pending.set(guestId, { action: action, requested: answer.requested, asked: asked });
  }
  if (answer !== null && answer.result === 'refused') {
    showPopup(`[vms] ${answer.reason}`);
  }
  drawWindow(vmsWin);
  readStatus(vmsWin);
}

// Reboot, which only a reboot-only guest (the router, the file server) has: asks first,
// and reboots on Yes.
async function pressReboot(vmsWin, guestId) {
  const guest = statusGuest(vmsWin, guestId);
  if (guest === null) {
    return;
  }
  if (vmsWin.confirmCancel) {
    return;
  }
  const confirmed = await confirmReboot(vmsWin, guest);
  if (confirmed) {
    askAction(vmsWin, guestId, 'reboot');
  }
}

// a guest of the last status read by its id, or null
function statusGuest(vmsWin, guestId) {
  if (vmsWin.status === null) {
    return null;
  }
  const guest = vmsWin.status.guests.find(statusRow => statusRow.id === guestId);
  return guest || null;
}

// The reboot prompt over the window, in the lists window's dialog style (as the Archive
// password and the Wi-Fi selector's prompt): the question, then No and Yes. Resolves
// true on Yes, false on No, Escape or the window closing.
// confirmReboot(vmsWin, { id: 100, type: 'qemu', name: 'router' }) -> true
function confirmReboot(vmsWin, guest) {
  return new Promise(resolve => {
    const guestType = GUEST_TYPES[guest.type] || { name: guest.type };
    const overlay = makeElement('div', 'list__overlay vms__overlay');
    overlay.innerHTML = `
    <div class="list__dialog vms__dialog">
      <div class="list__dialog-msg" id="vms__confirm-msg"></div>
      <div class="list__dialog-btns">
        ${gridButtonTemplate({ buttonId: CONFIRM_NO_ID, icon: 'fas fa-times', label: 'No', buttonClass: 'list__dlg-btn' })}
        ${gridButtonTemplate({ buttonId: CONFIRM_YES_ID, icon: 'fas fa-check', label: 'Yes', buttonClass: 'list__dlg-btn' })}
      </div>
    </div>`;
    // set as text: the name comes from Proxmox
    overlay.querySelector('#vms__confirm-msg').textContent =
      `Reboot ${guest.name} (${guestType.name} ${guest.id})? All users will be disconnected ` +
      `until the boot process has completed.`;
    vmsWin.win.appendChild(overlay);
    vmsWin.confirmCancel = () => finish(false);
    onButtons(overlay, (button) => {
      if (button.id === CONFIRM_YES_ID) {
        finish(true);
      } else if (button.id === CONFIRM_NO_ID) {
        finish(false);
      }
    });
    const onKey = (keyEvent) => {
      if (keyEvent.key === 'Escape') {
        finish(false);
      }
    };
    document.addEventListener('keydown', onKey);
    // removes the prompt and settles with the answer, once
    function finish(answer) {
      document.removeEventListener('keydown', onKey);
      vmsWin.confirmCancel = null;
      overlay.remove();
      resolve(answer);
    }
  });
}

// the guest a control's id names: 'vms__reboot-100' -> 100
function guestIdOf(elementId) {
  const idParts = elementId.split('-');
  return Number(idParts[idParts.length - 1]);
}

// One handler for the window's buttons.
function pressButton(vmsWin, button) {
  if (button.classList.contains('is-disabled')) {
    return;
  }
  if (button.id.startsWith('vms__reboot-')) {
    pressReboot(vmsWin, guestIdOf(button.id));
    return;
  }
  switch (button.id) {
    case 'vms__back':
      closeVmsWindow();
      if (vmsWin.onBack) {
        vmsWin.onBack();
      }
      break;
    case 'vms__refresh':
      showSpinner(vmsWin.refreshText, vmsWin.refreshSpinner, true);
      readStatus(vmsWin);
      break;
  }
}

