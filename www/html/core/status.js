// Automate - a status kept current on its buttons' status icons. A button that names a
// device of a status (statusIds on its template, or a grid row's status, rooms.js)
// shows a status icon in its upper right corner (statusIconsTemplate()). A
// StatusRefresher reads its status with one request and paints each device's icon: green
// on, black off, red an error, and a device's change, starting or paused. It paints
// only the icons of its own status scope (statusScopeAttribute()), so a page
// keeps several statuses, each read on its own and none waiting for another: the
// room's (core/rooms.js) and the Pixels' (apps/pixels.js).
//
// A status is a subclass, which gives:
//   readStatus(quietRequest)  makes the one request and answers what it read (a
//                             reading), or null when the request failed; quietRequest
//                             true has the failure only logged (sendCmd()'s quiet)
//   showReading(reading)      shows a reading: its devices through showDevices(), and
//                             whatever else it holds
//   showReadFailure()         optional: the request has failed for good; every icon of
//                             the scope turns red unless the subclass shows it otherwise
// showStatus() reads and re-arms every REFRESH_INTERVAL seconds, hideStatus() stops,
// restartStatus() reads again at once, destroy() ends the instance. refreshSoon() reads
// again shortly after something was picked in a menu, which reportStatusPick() tells
// the page of.
// A read, or a device in it, that did not answer is read again STATUS_READ_ATTEMPTS times in
// all before it is shown: until then its icons keep what they showed and nothing is
// reported.

import { REFRESH_INTERVAL, STATUS_QUICK_REFRESH_DELAYS, STATUS_READ_ATTEMPTS,
  STATUS_RETRY_DELAY } from './opts.js';
import { reportNotConnected, reportException } from './error.js';

//// status icons ////

// A status icon is a small dot in a button's upper right corner that shows a device's
// state (roomstate.css). A button template given statusIds draws one per id, and
// whoever reads the devices paints them: showStatusIcon() with each reading, and
// idleStatusIcon() once the readings are no longer kept current. Each status kept
// current (the room's, the Pixels') has the icons of its own
// status scope: the part of the page drawn with statusScopeAttribute().
const STATUS_ICON_CLASS = 'status-icon';
const STATUS_ICONS_CLASS = 'status-icons';
const STATUS_ICONS_SPLIT_CLASS = 'status-icons--split';

// What a status icon shows, each state its class: on green, off black, error red, and
// for a player, starting while it is on its way to on, which only a kind draws
// (STATUS_ICON_KINDS), and for a set of LEDs, paused while it is lit with no effect
// running, the green dot. blank is a reading with nothing to show, as another button's
// icon already shows it: no dot is drawn (roomstate.css has no rule for it)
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

// A status icon's kind draws its states its own way, in the dot's place and at its
// size (roomstate.css); with no kind an icon is the dot. A kind is made of two parts,
// each a class its icons take: plays, a solid green play while on, pulsing while
// starting, and blank while off, nothing while off. Each kind is its classes and the
// glyph its icons hold:
// playback, a player's: plays and is blank while off (stopped);
// leds, a set of LEDs': plays while an effect runs, the green dot while lit with none
// running (paused), and the black dot while off;
// marker, a mark that is there only while on: the green dot, and blank while off.
// An error is the red dot, as any icon's.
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

// A button's status icons in its upper right corner, one per id; '' with no ids. One id
// is a dot. Two are one dot split down the middle, the first device its left half and
// the second its right, each half an icon of its own to paint. More stand side by
// side. Each starts with no state, drawn only once it is given one. statusKind, one of
// STATUS_ICON_KINDS ('playback', 'leds', 'marker'), draws a button's one icon that
// kind's way.
// statusIconsTemplate(['desk-lamp']); statusIconsTemplate(['floor-lamp', 'floor-accent']);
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

// Shows a reading on a status icon as current, in place of what it showed: 'on', 'off'
// or 'error', and for a player 'starting', for a set of LEDs 'paused', and 'blank' for
// a reading with nothing to show.
// showStatusIcon(statusIcon('floor-lamp'), 'on')
export function showStatusIcon(icon, state) {
  const stateClasses = Object.values(STATUS_ICON_STATES);
  icon.classList.remove(STATUS_ICON_IDLE_CLASS, ...stateClasses);
  icon.classList.add(STATUS_ICON_STATES[state]);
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

// A pick that changes a device has its status read again soon after, so the status
// icons show what it did (reportStatusPick() and refreshSoon()): the status of the scope the pick is in (statusScopeOf()), or every
// status for a pick outside them all, as a scene's. Every item in the menu of a button
// that shows status icons is such a pick. A button with no status icon joins in when
// its template is given statusRefresh: true: a dropdown button for the items in its
// menu (the scenes), a plain button for its own press. An item that changes no
// device's on or off is left out with STATUS_NO_REFRESH_CLASS on its row, which a
// drawn row takes from noStatusRefresh in its row object (createListItem() in
// dropdowns.js), as the bedroom Ambient menu's Picker does:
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

// What a status icon shows for a device of a status, { id, name, value, status,
// unanswered }: status true is on, false off, and null a reading that is neither (the
// device's error). unanswered is true for an error that says the device did not answer
// (not reachable, timed out, or a serial device silent while it starts up or shuts
// down, nodeapi/rooms.js), which is read again before it is shown (deviceAwaitsRetry()).
// A device may also have a change, what it does that is neither plainly on nor off: a
// player 'starting' while it is on its way to playing, a set of LEDs 'paused' while it
// is lit with no effect running, and DEVICE_CHANGE_BLANK for a reading its icon leaves
// out, as another button's icon already shows it. It is shown ahead of the status.
// deviceIconState({ id: 'floor-lamp', name: 'Floor Lamp', value: '1', status: true }) -> 'on'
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

  // Paints the scope's status icons from a status's devices:
  // [{ id: 'floor-lamp', name: 'Floor Lamp', value: '1', status: true, unanswered: false }].
  // statusName is what was read, for a failure's report ('the livingrm status').
  // A device with no icon on the page paints nothing, and an icon no device answered for
  // turns red, as its button names a device the status does not have. A device that
  // did not answer (its unanswered) keeps its icon as it was until it has gone
  // unanswered STATUS_READ_ATTEMPTS reads in a row (deviceAwaitsRetry()). Every failure of
  // the read is then reported together (reportFailures()).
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
        showStatusIcon(icon, iconState);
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

  // Reports a read's failed devices, [{ name: 'Floor Lamp', reason: 'commonAPIRequest
  // exception: …', unanswered: true }], in one popup: Not connected when none of them
  // answered, otherwise an exception with each device's reason. A run of reads with failures
  // shows the popup once, for the first, and the rest only keep their icons red; a
  // read with no failure, and no device still to be tried again (retryPending), ends
  // the run.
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

  // Something was picked that changes what the status reads: reads it 1 s from now, 2 s
  // after that read lands and 5 s after the next (STATUS_QUICK_REFRESH_DELAYS), then every
  // REFRESH_INTERVAL seconds as before. Called again meanwhile, it starts over from the
  // 1 s. A read on its way is dropped, as it may have left before the pick reached the
  // device.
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

  // Stops refreshing, marking every reading as no longer current: each icon holds its
  // last state, turned mostly transparent, and an error keeps its red. A read still on
  // its way is dropped, or its answer would paint the icons as live and start the
  // refresh again. A quick run under way ends with it, as do the tries of a read that
  // went unanswered.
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

// Tells the page (its handler, setStatusPickHandler()) of a pick that has a status read
// again soon: pickRefreshesStatus() says which picks, and the status scope the pick is
// in (statusScopeOf()) which status, a pick outside every scope (a scene's) having them
// all read. element is what was picked or anything in it. The page calls it with every
// click's target, before the click closes the menus, and the rows that act on something
// other than a click call it themselves (a switch flipped, a slider let go).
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
