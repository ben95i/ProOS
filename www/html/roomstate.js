// Automate - device status icons on the room's buttons. A button that names a device of
// the room's status (a grid row's status, roomgrid.js) shows a status icon in its upper
// right corner, drawn by the button templates (statusIconsTemplate(), utils.js). This
// reads the room on screen with one request, /api/<room>/status, which answers every
// device as an array, and paints each device's icon: green on, black off, red an error.
// new RoomStateManager(onHvac, roomRoute); showRoomState() reads the room and re-arms
// every REFRESH_INTERVAL seconds, hideRoomState() stops, destroy() ends the instance. Each
// read hands onHvac the reply's HVAC field ({ running, sensor, reply }), or null when the
// read failed. refreshSoon() reads again shortly after something was picked in a menu.

import { sendCmd, REFRESH_INTERVAL, statusIcon, allStatusIcons, showStatusIcon,
  idleStatusIcon, isOfflineReply } from './utils.js';
import { reportNotConnected, reportException } from './error.js';

// What a status icon shows for a device of the room's status, { id, name, value, status }:
// status true is on, false off, and null a reading that is neither (the device's error).
// deviceIconState({ id: 'floor-lamp', name: 'Floor Lamp', value: '1', status: true }) -> 'on'
function deviceIconState(device) {
  if (device.status === true) {
    return 'on';
  }
  if (device.status === false) {
    return 'off';
  }
  return 'error';
}

// The quick reads after an item is picked in the menu of a button with a status icon,
// so the icon shows what the pick did as soon as the device has done it: the seconds
// from the pick to the first read, then from each read landing to the next. After the
// last, the reads are REFRESH_INTERVAL seconds apart again.
const QUICK_REFRESH_DELAYS = [1, 2, 5];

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
    // a failed request shows its popup, unless this run of failures has shown one
    const resp = await sendCmd(roomRoute, 'status', '', { quiet: this.failureShown });
    // isRunning belongs to whoever replaced this request
    if (this.stale(gen)) {
      return;
    }
    if (resp === null) {
      this.failureShown = true;
      this.showHvac(null);
      this.showReadFailure();
      this.hideRoomState();
      return;
    }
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
  // [{ id: 'floor-lamp', name: 'Floor Lamp', value: '1', status: true }]. A device with
  // no icon on the page paints nothing, and an icon no device answered for turns red,
  // as its button names a device the room's status does not have. Every failure of the
  // read is then reported together (reportFailures()).
  showDevices(roomRoute, devices) {
    const unansweredIcons = new Set(allStatusIcons());
    const failedDevices = [];
    let deviceList = [];
    if (Array.isArray(devices)) {
      deviceList = devices;
    }
    deviceList.forEach(device => {
      const iconState = deviceIconState(device);
      if (iconState === 'error') {
        failedDevices.push({ name: device.name, reason: String(device.value) });
      }
      const icon = statusIcon(device.id);
      if (icon) {
        showStatusIcon(icon, iconState);
        unansweredIcons.delete(icon);
      }
    });
    unansweredIcons.forEach(icon => {
      showStatusIcon(icon, 'error');
      failedDevices.push({ name: icon.id, reason: 'no such device in the room\'s status' });
    });
    this.reportFailures(roomRoute, failedDevices);
  }

  // Reports a read's failed devices, [{ name: 'Floor Lamp', reason: 'commonAPIRequest
  // exception: …' }], in one popup: Not connected when none of them answered the API,
  // otherwise an exception with each device's reason. A run of reads with failures
  // shows the popup once, for the first, and the rest only keep their icons red; a
  // read with no failure ends the run.
  reportFailures(roomRoute, failedDevices) {
    if (failedDevices.length === 0) {
      this.failureShown = false;
      return;
    }
    if (this.failureShown) {
      return;
    }
    this.failureShown = true;
    const what = `reading the ${roomRoute} status`;
    const allOffline = failedDevices.every(device => isOfflineReply(device.reason));
    if (allOffline) {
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
  // way, otherwise REFRESH_INTERVAL
  nextRefreshDelay() {
    if (this.quickRunUnderWay()) {
      return QUICK_REFRESH_DELAYS[this.quickReadsBegun];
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
    await this.showRoomState();
  }

  // Stops refreshing, marking every reading as no longer current: each icon holds its
  // last state with the idle hatch over it, and an error keeps its red. A read still on
  // its way is dropped, or its answer would paint the icons as live and start the
  // refresh again. A quick run under way ends with it.
  hideRoomState() {
    this.stopRoomStateTimer();
    this.endQuickRun();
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
