// Automate - a status kept current on its buttons' status icons. A StatusRefresher reads
// its status with one request and paints each device's icon in its own status scope, so a
// page keeps several statuses, each read on its own. A status is a subclass that gives
// readStatus() and showReading(), and showReadFailure() when it shows a failed read its
// own way. An unanswered read is tried again before it is shown.
// See www/CLAUDE.md, *Device status icons*.

import { REFRESH_INTERVAL, STATUS_QUICK_REFRESH_DELAYS, STATUS_READ_ATTEMPTS,
  STATUS_RETRY_DELAY } from './opts.js';
import { reportNotConnected, reportException } from './error.js';

//// status icons ////

// A status icon is a small dot in a button's upper right corner that shows a device's
// state (roomstate.css). Whoever reads the devices paints the icons of its own status
// scope, with showStatusIcon() and idleStatusIcon().
const STATUS_ICON_CLASS = 'status-icon';
const STATUS_ICONS_CLASS = 'status-icons';
const STATUS_ICONS_SPLIT_CLASS = 'status-icons--split';

// What a status icon shows, each state its class: on, off and error, starting for a
// player on its way to on, and paused for LEDs lit with no effect running. blank is a
// reading with nothing to show, for which no dot is drawn.
const STATUS_ICON_STATES = {
  on: 'status-on',
  off: 'status-off',
  error: 'status-error',
  starting: 'status-starting',
  paused: 'status-paused',
  blank: 'status-blank'
};

// with a state: a reading that is no longer current, its dot mostly transparent
const STATUS_ICON_IDLE_CLASS = 'status-idle';

// A status icon's kind draws its states its own way, in the dot's place, from two parts:
// plays (a green play while on) and blank while off (nothing while off).
// See www/CLAUDE.md, *Device status icons*, *Kinds*.
const STATUS_ICON_PLAYS_CLASS = 'status-icon--plays';

const STATUS_ICON_BLANK_OFF_CLASS = 'status-icon--blank-off';

const STATUS_ICON_PLAY_GLYPH = '<i class="fas fa-play status-icon__play"></i>';

const STATUS_ICON_KINDS = {
  playback: {
    kindClass: `${STATUS_ICON_PLAYS_CLASS} ${STATUS_ICON_BLANK_OFF_CLASS}`,
    glyphs: STATUS_ICON_PLAY_GLYPH
  },
  leds: {
    kindClass: STATUS_ICON_PLAYS_CLASS,
    glyphs: STATUS_ICON_PLAY_GLYPH
  },
  marker: {
    kindClass: STATUS_ICON_BLANK_OFF_CLASS,
    glyphs: ''
  }
};

// A status icon's element id: statusIconId('floor-lamp') -> 'status-icon-floor-lamp'
export function statusIconId(statusId) {
  return `status-icon-${statusId}`;
}

// A button's status icons in its upper right corner, one per id, or '' with no ids. Two
// ids make one dot split down the middle, and statusKind, one of STATUS_ICON_KINDS,
// draws a button's one icon that kind's way.
// statusIconsTemplate(['relax'], 'playback')
export function statusIconsTemplate(statusIds, statusKind) {
  if (!statusIds || statusIds.length === 0) {
    return '';
  }
  let iconClass = STATUS_ICON_CLASS;
  let iconGlyphs = '';
  if (statusKind !== undefined) {
    const iconKind = STATUS_ICON_KINDS[statusKind];
    iconClass = `${iconClass} ${iconKind.kindClass}`;
    iconGlyphs = iconKind.glyphs;
  }
  let iconsMarkup = '';
  statusIds.forEach(statusId => {
    iconsMarkup += `<span class="${iconClass}" id="${statusIconId(statusId)}">${iconGlyphs}</span>`;
  });
  let iconsClass = STATUS_ICONS_CLASS;
  if (statusIds.length === 2) {
    iconsClass = `${iconsClass} ${STATUS_ICONS_SPLIT_CLASS}`;
  }
  return `<span class="${iconsClass}">${iconsMarkup}</span>`;
}

// The status icon drawn for an id, or null with none on the page: statusIcon('floor-lamp')
export function statusIcon(statusId) {
  return document.getElementById(statusIconId(statusId));
}

// the attribute that names the status scope a part of the page belongs to
const STATUS_SCOPE_ATTRIBUTE = 'data-status-scope';

// The attribute, for a template, that makes an element and all in it one status scope:
// its status icons are that status's to paint (statusIconsIn()), and a pick in it has
// that status alone read again (statusScopeOf()).
// `<fieldset class="btn-group" ${statusScopeAttribute('pixels')}>` -> data-status-scope="pixels"
export function statusScopeAttribute(scope) {
  return `${STATUS_SCOPE_ATTRIBUTE}="${scope}"`;
}

// The status scope an element is in, or null outside every scope:
// statusScopeOf(document.getElementById('btn-cmd-leds-off')) -> 'pixels'
export function statusScopeOf(element) {
  const scopeElement = element.closest(`[${STATUS_SCOPE_ATTRIBUTE}]`);
  if (scopeElement === null) {
    return null;
  }
  return scopeElement.getAttribute(STATUS_SCOPE_ATTRIBUTE);
}

// every status icon drawn in a status scope, as an array: statusIconsIn('room')
export function statusIconsIn(scope) {
  const icons = document.querySelectorAll(`[${STATUS_SCOPE_ATTRIBUTE}="${scope}"] .${STATUS_ICON_CLASS}`);
  return Array.from(icons);
}

// What a status icon shows, one of STATUS_ICON_STATES' names, or null with nothing read
// yet: statusIconState(statusIcon('relax')) -> 'on'
export function statusIconState(icon) {
  for (const [state, stateClass] of Object.entries(STATUS_ICON_STATES)) {
    if (icon.classList.contains(stateClass)) {
      return state;
    }
  }
  return null;
}

// each status icon's reading, its device's own answer, as the icon was last shown with it
const statusIconReadings = new WeakMap();

// The reading a status icon was last shown with, as its device answered it, or null for
// an icon shown with none (nothing read yet, a failed read).
// statusIconReading(statusIcon('relax')) -> '1~rain'
export function statusIconReading(icon) {
  if (!statusIconReadings.has(icon)) {
    return null;
  }
  return statusIconReadings.get(icon);
}

// Shows a state on a status icon as current, in place of what it showed: 'on', 'off',
// 'error', 'starting' (a player), 'paused' (LEDs) or 'blank' (nothing to show). reading,
// when given, is the device's own answer, kept for statusIconReading().
// showStatusIcon(statusIcon('floor-lamp'), 'on'); showStatusIcon(statusIcon('relax'), 'on', '1~rain')
export function showStatusIcon(icon, state, reading) {
  const stateClasses = Object.values(STATUS_ICON_STATES);
  icon.classList.remove(STATUS_ICON_IDLE_CLASS, ...stateClasses);
  icon.classList.add(STATUS_ICON_STATES[state]);
  if (reading === undefined) {
    statusIconReadings.delete(icon);
    return;
  }
  statusIconReadings.set(icon, reading);
}

// Marks a status icon's reading as no longer current: its last state turned mostly
// transparent, so it is not mistaken for live. An error keeps its plain red.
export function idleStatusIcon(icon) {
  if (icon.classList.contains(STATUS_ICON_STATES.error)) {
    return;
  }
  icon.classList.add(STATUS_ICON_IDLE_CLASS);
}

//// which picks refresh a status ////

// The class of a button with no status icon whose picks have a status read again soon,
// and the class of a menu row left out of it, as a row that turns nothing on or off is.
// See www/CLAUDE.md, *Device status icons*, *Which picks*.
// <a id="bed_leds-colorprompt" class="${STATUS_NO_REFRESH_CLASS}">
export const STATUS_REFRESH_CLASS = 'status-refresh';

export const STATUS_NO_REFRESH_CLASS = 'no-status-refresh';

// the box dropdownButtonTemplate() draws a button and its menu in
export const DROPDOWN_CLASS = 'dropdown';

// Do the items of the menu this element is in have their status read again: is its
// dropdown's button one that shows status icons, or one drawn with statusRefresh? The
// element is the menu or anything in it (a row); false outside a dropdown.
// dropdownRefreshesStatus(document.getElementById('menu-0'))
export function dropdownRefreshesStatus(element) {
  const dropdown = element.closest(`.${DROPDOWN_CLASS}`);
  if (dropdown === null) {
    return false;
  }
  if (dropdown.classList.contains(STATUS_REFRESH_CLASS)) {
    return true;
  }
  const statusIcons = dropdown.querySelector(`.${STATUS_ICONS_CLASS}`);
  return statusIcons !== null;
}

// Is this element, or what it is in, a plain button drawn with statusRefresh, whose
// press has its status read again?
// buttonRefreshesStatus(event.target)
export function buttonRefreshesStatus(element) {
  const button = element.closest(`.button.${STATUS_REFRESH_CLASS}`);
  return button !== null;
}

// Is this row left out of the status refresh (STATUS_NO_REFRESH_CLASS)?
export function rowSkipsStatusRefresh(rowElement) {
  return rowElement.classList.contains(STATUS_NO_REFRESH_CLASS);
}

//// the status refresher ////

// What a status icon shows for a device of a status: its change when it has one
// (starting, paused or blank), otherwise on, off or error by its status.
// See www/CLAUDE.md, *Device status icons*.
// deviceIconState({ id: 'relax', value: 'starting~rain', status: false, change: 'starting' }) -> 'starting'
function deviceIconState(device) {
  if (DEVICE_CHANGES.includes(device.change)) {
    return device.change;
  }
  if (device.status === true) {
    return 'on';
  }
  if (device.status === false) {
    return 'off';
  }
  return 'error';
}

// the change of a device whose reading its icon leaves out: no dot is drawn
export const DEVICE_CHANGE_BLANK = 'blank';
// the change of LEDs lit with no effect running: the green dot on an icon that plays
export const DEVICE_CHANGE_PAUSED = 'paused';

// a device's change that has an icon state of its own, by the same name
const DEVICE_CHANGES = ['starting', DEVICE_CHANGE_PAUSED, DEVICE_CHANGE_BLANK];

export default class StatusRefresher {

  // scope: the status scope whose icons this status paints ('room', 'pixels')
  constructor(scope) {
    this.scope = scope;
    this.timerID = null;
    this.isRunning = false;
    // set by destroy(); a late response is dropped instead of re-arming the refresh
    this.dead = false;
    // bumped per request, so a reply overtaken by a newer read (a room switch) is dropped
    this.requestGen = 0;
    // true from a failure's popup until a read with no failure, so a run of failed reads
    // shows the one popup and the rest only turn their icons red
    this.failureShown = false;
    // how many of the quick reads after a menu pick have begun; all of them while no
    // quick run is under way
    this.quickReadsBegun = STATUS_QUICK_REFRESH_DELAYS.length;
    // how many reads in a row the whole request has gone unanswered
    this.unansweredRequests = 0;
    // device id -> how many reads in a row the device has gone unanswered
    this.unansweredDevices = new Map();
    // true while a read that went unanswered is still to be tried again, so the next
    // read is booked STATUS_RETRY_DELAY seconds ahead
    this.retryPending = false;
  }

  // The subclass's: makes the status's one request and answers what it read, or null
  // when the request failed. quietRequest true has the failure only logged.
  async readStatus(quietRequest) {
    throw new Error(`StatusRefresher: the ${this.scope} status has no readStatus(${quietRequest})`);
  }

  // The subclass's: shows what readStatus() answered.
  showReading(reading) {
    throw new Error(`StatusRefresher: the ${this.scope} status has no showReading(${reading})`);
  }

  // every status icon of this status's scope
  statusIcons() {
    return statusIconsIn(this.scope);
  }

  // forgets every unanswered read counted so far (a room switch, the refresh stopping)
  forgetUnanswered() {
    this.unansweredRequests = 0;
    this.unansweredDevices.clear();
    this.retryPending = false;
  }

  // is the read being counted now the last try, the one whose failure is shown:
  // isLastAttempt(3) -> true with STATUS_READ_ATTEMPTS 3
  isLastAttempt(unansweredCount) {
    return unansweredCount >= STATUS_READ_ATTEMPTS;
  }

  // is this answer overtaken: torn down, or a newer request (a room switch)
  stale(gen) {
    return this.dead || gen !== this.requestGen;
  }

  // reads the status with one request and shows it
  async showStatus() {
    if (this.isRunning || this.dead) return;
    // a refresh from the previous cycle may still be armed
    this.stopTimer();
    this.isRunning = true;
    this.requestGen += 1;
    const gen = this.requestGen;
    // a failed request shows its popup on its last try, unless this run of failures
    // has shown one
    const attemptNumber = this.unansweredRequests + 1;
    const lastAttempt = this.isLastAttempt(attemptNumber);
    const quietRequest = this.failureShown || !lastAttempt;
    const reading = await this.readStatus(quietRequest);
    // isRunning belongs to whoever replaced this request
    if (this.stale(gen)) {
      return;
    }
    if (reading === null) {
      this.unansweredRequests = attemptNumber;
      if (!lastAttempt) {
        // tried again soon, the icons left as they are
        this.retryPending = true;
        this.armRefresh();
        return;
      }
      this.failureShown = true;
      this.showReadFailure();
      this.hideStatus();
      return;
    }
    this.unansweredRequests = 0;
    this.retryPending = false;
    this.showReading(reading);
    this.armRefresh();
  }

  // Paints the scope's status icons from a status's devices and reports every failure of
  // the read together, statusName naming what was read. An icon no device answered for
  // turns red, and a device that did not answer keeps its icon until its retries end.
  // [{ id: 'floor-lamp', name: 'Floor Lamp', value: '1', status: true, unanswered: false }]
  showDevices(statusName, devices) {
    const unansweredIcons = new Set(this.statusIcons());
    const failedDevices = [];
    let retryPending = false;
    let deviceList = [];
    if (Array.isArray(devices)) {
      deviceList = devices;
    }
    deviceList.forEach(device => {
      const iconState = deviceIconState(device);
      const icon = statusIcon(device.id);
      if (this.deviceAwaitsRetry(device, iconState)) {
        retryPending = true;
        unansweredIcons.delete(icon);
        return;
      }
      if (iconState === 'error') {
        failedDevices.push({
          name: device.name,
          reason: String(device.value),
          unanswered: device.unanswered === true
        });
      }
      if (icon) {
        showStatusIcon(icon, iconState, device.value);
        unansweredIcons.delete(icon);
      }
    });
    unansweredIcons.forEach(icon => {
      showStatusIcon(icon, 'error');
      failedDevices.push({
        name: icon.id,
        reason: `no such device in ${statusName}`,
        unanswered: false
      });
    });
    this.retryPending = retryPending;
    this.reportFailures(statusName, failedDevices, retryPending);
  }

  // Counts a device's read and answers true while one that did not answer is still to
  // be tried again, so its icon is left alone and nothing is reported for it; a device
  // that answered, or failed some other way, starts its count over.
  // deviceAwaitsRetry({ id: 'stereo', value: 'Command failed …', unanswered: true }, 'error')
  // -> true on its 1st and 2nd read in a row, false on its 3rd
  deviceAwaitsRetry(device, iconState) {
    const unanswered = iconState === 'error' && device.unanswered === true;
    if (!unanswered) {
      this.unansweredDevices.delete(device.id);
      return false;
    }
    let unansweredCount = 1;
    if (this.unansweredDevices.has(device.id)) {
      unansweredCount = this.unansweredDevices.get(device.id) + 1;
    }
    this.unansweredDevices.set(device.id, unansweredCount);
    return !this.isLastAttempt(unansweredCount);
  }

  // Reports a read's failed devices in one popup: Not connected when none of them
  // answered, otherwise an exception with each device's reason. A run of reads with
  // failures shows the popup once, and a read with no failure and no retry pending ends it.
  // [{ name: 'Floor Lamp', reason: 'commonAPIRequest exception: …', unanswered: true }]
  reportFailures(statusName, failedDevices, retryPending) {
    if (failedDevices.length === 0) {
      if (!retryPending) {
        this.failureShown = false;
      }
      return;
    }
    if (this.failureShown) {
      return;
    }
    this.failureShown = true;
    const what = `reading ${statusName}`;
    const allUnanswered = failedDevices.every(device => device.unanswered);
    if (allUnanswered) {
      const deviceNames = failedDevices.map(device => device.name);
      reportNotConnected(what, `No answer from ${deviceNames.join(', ')}`);
      return;
    }
    const deviceReasons = failedDevices.map(device => `${device.name}: ${device.reason}`);
    reportException(what, deviceReasons.join('; '));
  }

  // The read itself failed (readStatus() has reported it): every icon turns red.
  showReadFailure() {
    this.statusIcons().forEach(icon => showStatusIcon(icon, 'error'));
  }

  // is a quick run's read still to come
  quickRunUnderWay() {
    return this.quickReadsBegun < STATUS_QUICK_REFRESH_DELAYS.length;
  }

  // ends the quick run, so the next read is booked REFRESH_INTERVAL seconds ahead
  endQuickRun() {
    this.quickReadsBegun = STATUS_QUICK_REFRESH_DELAYS.length;
  }

  // the seconds until the next read: the quick run's next delay while one is under
  // way, STATUS_RETRY_DELAY while an unanswered read is to be tried again, otherwise
  // REFRESH_INTERVAL
  nextRefreshDelay() {
    if (this.quickRunUnderWay()) {
      return STATUS_QUICK_REFRESH_DELAYS[this.quickReadsBegun];
    }
    if (this.retryPending) {
      return STATUS_RETRY_DELAY;
    }
    return REFRESH_INTERVAL;
  }

  // books the next read; a quick run's read is counted as it begins
  armRefresh() {
    const delaySeconds = this.nextRefreshDelay();
    this.timerID = setTimeout(() => {
      this.isRunning = false;
      if (this.quickRunUnderWay()) {
        this.quickReadsBegun += 1;
      }
      this.showStatus();
    }, delaySeconds * 1000);
  }

  // Something was picked that changes what the status reads: starts the quick reads of
  // STATUS_QUICK_REFRESH_DELAYS over, after which the refresh goes on as before. A read on
  // its way is dropped, as it may have left before the pick reached the device.
  refreshSoon() {
    if (this.dead) {
      return;
    }
    this.stopTimer();
    this.requestGen += 1;
    this.quickReadsBegun = 0;
    // a read is booked, so the click's own showStatus() leaves it be
    this.isRunning = true;
    this.armRefresh();
  }

  // Reads again straight away, with the quick run and the unanswered reads counted so
  // far forgotten (a room switch: the new room's icons are drawn with no state, so they
  // show nothing until its status lands).
  async restartStatus() {
    this.stopTimer();
    this.endQuickRun();
    this.forgetUnanswered();
    await this.showStatus();
  }

  // Stops refreshing and marks every reading as no longer current, ending a quick run and
  // the retries of an unanswered read. A read still on its way is dropped, or its answer
  // would paint the icons as live and start the refresh again.
  hideStatus() {
    this.stopTimer();
    this.endQuickRun();
    this.forgetUnanswered();
    this.requestGen += 1;
    this.statusIcons().forEach(icon => idleStatusIcon(icon));
  }

  // drops the pending refresh, including one armed mid-request
  stopTimer() {
    clearTimeout(this.timerID);
    this.timerID = null;
    this.isRunning = false;
  }

  // Ends the instance; an answer in flight is dropped by stale().
  destroy() {
    this.dead = true;
    this.stopTimer();
    this.requestGen += 1;
  }
}

//// status picks ////

// a menu's row: the rows drawMenu() draws, and the ones a button's template writes out
const MENU_ROW_SELECTOR = '.dd-content a';

// The page's handler for a pick, (scope) => void, null until setStatusPickHandler() sets
// it: it has the status of that status scope ('room', 'pixels') read again soon, or
// every status for a null scope. Without one a pick is not reported.
let statusPickHandler = null;

// Sets the page's handler for a pick that has a status read again soon.
// setStatusPickHandler((scope) => refreshStatuses(scope))
export function setStatusPickHandler(handler) {
  if (typeof handler === 'function') {
    statusPickHandler = handler;
  }
}

// Does a pick of this element have a status read again soon: a menu row by its menu's
// button (dropdownRefreshesStatus()), unless the row is left out
// (rowSkipsStatusRefresh()), and anything else by its own button.
function pickRefreshesStatus(element) {
  const rowElement = element.closest(MENU_ROW_SELECTOR);
  if (rowElement === null) {
    return buttonRefreshesStatus(element);
  }
  if (rowSkipsStatusRefresh(rowElement)) {
    return false;
  }
  return dropdownRefreshesStatus(rowElement);
}

// Tells the page's handler of a pick that has a status read again soon, with the status
// scope the pick is in, or null outside every scope. The page calls it with every click's
// target, and a row that acts on something other than a click calls it itself.
// reportStatusPick(event.target)
export function reportStatusPick(element) {
  if (!pickRefreshesStatus(element)) {
    return;
  }
  if (statusPickHandler === null) {
    return;
  }
  const pickScope = statusScopeOf(element);
  statusPickHandler(pickScope);
}
