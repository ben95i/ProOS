// Automate - device status icons on the room's buttons. A button that names a device of
// the room's status (a grid row's status, roomgrid.js) shows a status icon in its upper
// right corner, drawn by the button templates (statusIconsTemplate(), utils.js). This
// reads the room on screen with one request, /api/<room>/status, which answers every
// device as an array, and paints each device's icon: green on, black off, red an error,
// and for a player on its way to playing, starting.
// new RoomStateManager(onHvac, roomRoute); showRoomState() reads the room and re-arms
// every REFRESH_INTERVAL seconds, hideRoomState() stops, destroy() ends the instance. Each
// read hands onHvac the reply's HVAC field ({ running, sensor, reply }), or null when the
// read failed. refreshSoon() reads again shortly after something was picked in a menu.
// A read, or a device in it, that did not answer is read again READ_ATTEMPTS times in
// all before it is shown: until then its icons keep what they showed and nothing is
// reported.

import { sendCmd, REFRESH_INTERVAL, statusIcon, allStatusIcons, showStatusIcon,
  idleStatusIcon } from '../core/utils.js';
import { reportNotConnected, reportException } from '../core/error.js';

// What a status icon shows for a device of the room's status, { id, name, value, status,
// unanswered }: status true is on, false off, and null a reading that is neither (the
// device's error). unanswered is true for an error that says the device did not answer
// (not reachable, timed out, or a serial device silent while it starts up or shuts
// down, nodeapi/rooms.js), which is read again before it is shown (deviceAwaitsRetry()).
// A player also has a change, 'starting' while it is on its way to playing, which is
// shown ahead of its status.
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

// a device's change that has an icon state of its own, by the same name
const DEVICE_CHANGES = ['starting'];

// The quick reads after an item is picked in the menu of a button with a status icon,
// so the icon shows what the pick did as soon as the device has done it: the seconds
// from the pick to the first read, then from each read landing to the next. After the
// last, the reads are REFRESH_INTERVAL seconds apart again.
const QUICK_REFRESH_DELAYS = [1, 2, 5];

// How many reads in a row must go unanswered (a device the API marks unanswered, or
// the whole request) before the failure is shown: the first ones are quiet, the icons
// keeping their last state, and the last turns them red and shows the popup.
const READ_ATTEMPTS = 3;
// the seconds from a read that went unanswered to the one that tries again
const RETRY_DELAY = 2;

export default class RoomStateManager {

  constructor(onHvac, roomRoute) {
    this.onHvac = onHvac;
    // () => the API route of the room on screen ('livingrm'), its status at /api/<room>/status
    this.roomRoute = roomRoute;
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

  // reads the room's status with one request and paints its devices' icons
  async showRoomState() {
    if (this.isRunning || this.dead) return;
    // a refresh from the previous cycle may still be armed
    this.stopRoomStateTimer();
    this.isRunning = true;
    const gen = ++this.requestGen;
    const roomRoute = this.roomRoute();
    // a failed request shows its popup on its last try, unless this run of failures
    // has shown one
    const attemptNumber = this.unansweredRequests - -1;
    const lastAttempt = this.isLastAttempt(attemptNumber);
    const quietRequest = this.failureShown || !lastAttempt;
    const resp = await sendCmd(roomRoute, 'status', '', { quiet: quietRequest });
    // isRunning belongs to whoever replaced this request
    if (this.stale(gen)) {
      return;
    }
    if (resp === null) {
      this.unansweredRequests = attemptNumber;
      if (!lastAttempt) {
        // tried again soon, the icons and the HVAC button left as they are
        this.retryPending = true;
        this.armRefresh();
        return;
      }
      this.failureShown = true;
      this.showHvac(null);
      this.showReadFailure();
      this.hideRoomState();
      return;
    }
    this.unansweredRequests = 0;
    this.retryPending = false;
    this.showHvac(resp.HVAC);
    // a room turned away from while it was read has no icons on the page
    if (roomRoute === this.roomRoute()) {
      this.showDevices(roomRoute, resp.devices);
    }
    this.armRefresh();
  }

  // hands the reply's HVAC field to onHvac; one missing from the reply counts as failed
  showHvac(hvac) {
    let reading = null;
    if (hvac) {
      reading = hvac;
    }
    this.onHvac(reading);
  }

  // Paints the status icons on the page from the room's devices, the reply's array:
  // [{ id: 'floor-lamp', name: 'Floor Lamp', value: '1', status: true, unanswered: false }].
  // A device with no icon on the page paints nothing, and an icon no device answered for
  // turns red, as its button names a device the room's status does not have. A device
  // that did not answer (its unanswered) keeps its icon as it was until it has gone
  // unanswered READ_ATTEMPTS reads in a row (deviceAwaitsRetry()). Every failure of
  // the read is then reported together (reportFailures()).
  showDevices(roomRoute, devices) {
    const unansweredIcons = new Set(allStatusIcons());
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
        reason: 'no such device in the room\'s status',
        unanswered: false
      });
    });
    this.retryPending = retryPending;
    this.reportFailures(roomRoute, failedDevices, retryPending);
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
      unansweredCount = this.unansweredDevices.get(device.id) - -1;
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
  reportFailures(roomRoute, failedDevices, retryPending) {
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
    const what = `reading the ${roomRoute} status`;
    const allUnanswered = failedDevices.every(device => device.unanswered);
    if (allUnanswered) {
      const deviceNames = failedDevices.map(device => device.name);
      reportNotConnected(what, `No answer from ${deviceNames.join(', ')}`);
      return;
    }
    const deviceReasons = failedDevices.map(device => `${device.name}: ${device.reason}`);
    reportException(what, deviceReasons.join('; '));
  }

  // The read itself failed (sendCmd() has reported it): every icon turns red.
  showReadFailure() {
    allStatusIcons().forEach(icon => showStatusIcon(icon, 'error'));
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
      this.showRoomState();
    }, delaySeconds * 1000);
  }

  // Something was picked in the menu of a button with a status icon: reads the room
  // 1 s from now, 2 s after that read lands and 5 s after the next (QUICK_REFRESH_DELAYS),
  // then every REFRESH_INTERVAL seconds as before. Called again meanwhile, it starts
  // over from the 1 s. A read on its way is dropped, as it may have left before the
  // pick reached the device.
  refreshSoon() {
    if (this.dead) {
      return;
    }
    this.stopRoomStateTimer();
    this.requestGen++;
    this.quickReadsBegun = 0;
    // a read is booked, so the click's own showRoomState() leaves it be
    this.isRunning = true;
    this.armRefresh();
  }

  // Room switch: re-reads straight away. The new room's icons are drawn with no state,
  // so they show nothing until its status lands.
  async restartRoomState() {
    this.stopRoomStateTimer();
    this.endQuickRun();
    this.forgetUnanswered();
    await this.showRoomState();
  }

  // Stops refreshing, marking every reading as no longer current: each icon holds its
  // last state, turned mostly transparent, and an error keeps its red. A read still on
  // its way is dropped, or its answer would paint the icons as live and start the
  // refresh again. A quick run under way ends with it, as do the tries of a read that
  // went unanswered.
  hideRoomState() {
    this.stopRoomStateTimer();
    this.endQuickRun();
    this.forgetUnanswered();
    this.requestGen++;
    allStatusIcons().forEach(icon => idleStatusIcon(icon));
  }

  // drops the pending refresh, including one armed mid-request
  stopRoomStateTimer() {
    clearTimeout(this.timerID);
    this.timerID = null;
    this.isRunning = false;
  }

  // Ends the instance; an answer in flight is dropped by stale().
  destroy() {
    this.dead = true;
    this.stopRoomStateTimer();
    this.requestGen++;
  }
}
