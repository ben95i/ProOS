// Automate - a status kept current on its buttons' status icons. A button that names a
// device of a status (statusIds on its template, or a grid row's status, roomgrid.js)
// shows a status icon in its upper right corner (statusIconsTemplate(), utils.js). A
// StatusRefresher reads its status with one request and paints each device's icon: green
// on, black off, red an error, and a device's change, starting or paused. It paints
// only the icons of its own status scope (statusScopeAttribute(), utils.js), so a page
// keeps several statuses, each read on its own and none waiting for another: the
// room's (rooms/roomstate.js) and the Pixels' (apps/pixelstatus.js).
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
// again shortly after something was picked in a menu.
// A read, or a device in it, that did not answer is read again READ_ATTEMPTS times in
// all before it is shown: until then its icons keep what they showed and nothing is
// reported.

import { REFRESH_INTERVAL, statusIcon, statusIconsIn, showStatusIcon,
  idleStatusIcon } from './utils.js';
import { reportNotConnected, reportException } from './error.js';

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

// The quick reads after an item is picked in the menu of a button with a status icon,
// so the icon shows what the pick did as soon as the device has done it: the seconds
// from the pick to the first read, then from each read landing to the next. After the
// last, the reads are REFRESH_INTERVAL seconds apart again.
const QUICK_REFRESH_DELAYS = [1, 2, 5];

// How many reads in a row must go unanswered (a device its status marks unanswered, or
// the whole request) before the failure is shown: the first ones are quiet, the icons
// keeping their last state, and the last turns them red and shows the popup.
const READ_ATTEMPTS = 3;
// the seconds from a read that went unanswered to the one that tries again
const RETRY_DELAY = 2;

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
    this.quickReadsBegun = QUICK_REFRESH_DELAYS.length;
    // how many reads in a row the whole request has gone unanswered
    this.unansweredRequests = 0;
    // device id -> how many reads in a row the device has gone unanswered
    this.unansweredDevices = new Map();
    // true while a read that went unanswered is still to be tried again, so the next
    // read is booked RETRY_DELAY seconds ahead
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
  // isLastAttempt(3) -> true with READ_ATTEMPTS 3
  isLastAttempt(unansweredCount) {
    return unansweredCount >= READ_ATTEMPTS;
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
  // unanswered READ_ATTEMPTS reads in a row (deviceAwaitsRetry()). Every failure of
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
    return this.quickReadsBegun < QUICK_REFRESH_DELAYS.length;
  }

  // ends the quick run, so the next read is booked REFRESH_INTERVAL seconds ahead
  endQuickRun() {
    this.quickReadsBegun = QUICK_REFRESH_DELAYS.length;
  }

  // the seconds until the next read: the quick run's next delay while one is under
  // way, RETRY_DELAY while an unanswered read is to be tried again, otherwise
  // REFRESH_INTERVAL
  nextRefreshDelay() {
    if (this.quickRunUnderWay()) {
      return QUICK_REFRESH_DELAYS[this.quickReadsBegun];
    }
    if (this.retryPending) {
      return RETRY_DELAY;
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
  // after that read lands and 5 s after the next (QUICK_REFRESH_DELAYS), then every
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
