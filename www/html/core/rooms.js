// Automate - what the rooms share (server page): what draws a room and keeps it
// current, whichever room is on screen. A room itself, with its devices, menus and
// windows, is a module of its own in apps/ (livingrm.js, bedrm.js, bathrm.js).
//   the room grid      a room's button grid drawn and bound from its table of device
//                      rows (roomGridTemplate(), registerRoomGrid())
//   the room status    the status icons on the room's buttons, read with one request
//                      (RoomStateManager)
//   the room selector  the top bar's room name on a cube, turned by a swipe
//                      (roomCubeTemplate(), RoomSwipe)

import { sendCmd } from './api.js';
import { registerListeners, gridButtonTemplate,
  dropdownButtonTemplate } from './buttons.js';
import { volumeButtonsTemplate, volumeButtonListeners } from './volctrl.js';
import { removeDropdowns } from './dropdowns.js';
import { powerButtonTemplate, powerListeners } from './devicemenus.js';
import StatusRefresher from './status.js';
import { ROOM_REST_MS } from './opts.js';

//// the room grid ////

// The room grid builder: draws a room's button grid and registers its listeners from
// one table of device rows, so adding a device to a room is adding one row.
//
// A room module lists its grid as rows, in grid order:
//   { kind: 'power', route: 'bedrm/hub', cmd: 'brlamp1', icon: 'fad fa-lamp-desk', label: 'Dresser',
//     status: 'desk-lamp' }
//     a power menu button (powerButtonTemplate / showPowerMenu in devicemenus.js); route
//     is the device's API route, cmd the command its menu reads, and its switch sends
//     <cmd>on / <cmd>off. slider gives the menu a slider under the switch, which sends
//     its level as <cmd>_set: slider: 'always' for one that is always there (the floor
//     lamp's), slider: 'while-on' for one there only while the device is on (the
//     bedroom PC's display)
//   { kind: 'volume' }  the room's volume cluster (volctrl.js), from the config's key
//   { kind: 'sep' }     a grid separator line
//   { kind: 'button', template: { buttonId, icon, label }, press }
//     a plain grid button; template is gridButtonTemplate()'s options, press its handler
//   { kind: 'dropdown', template: { buttonId, icon, label, menuId, ... }, press }
//     a dropdown button; template is dropdownButtonTemplate()'s options, press its handler
//
// A power, button or dropdown row may name a status: the id of a device in the room's
// status (the id the API's addDevice() gives it, nodeapi/<room>.js), or an array of
// ids. Its button then shows that device's status icon in its upper right corner, which
// RoomStateManager paints with every read of the room: status: 'desk-lamp', or
// status: ['floor-lamp', 'floor-accent'] for two devices on one icon, split down the
// middle: the first its left half, the second its right. A button or dropdown row with
// one status may also name a statusKind, which draws its icon that kind's way in the
// dot's place (STATUS_ICON_KINDS in status.js): status: 'relax', statusKind: 'playback'
// is a player's, a green play while it plays and nothing while stopped, and
// status: 'ambient', statusKind: 'leds' a set of LEDs', a green play while an effect
// runs, the green dot while lit with none running and the black dot while off.
//
// A pick in the menu of a button with a status has the room's status read again soon
// after (reportStatusPick() in status.js). A row with no status joins in with
// refresh: true: a power or dropdown row for the items in its menu, a button row for
// its own press: { kind: 'button', template: { ... }, press, refresh: true }
//
// The room's config.template calls roomGridTemplate(config, rows), and the module calls
// registerRoomGrid(config, rows) once at load, beside the rows.

// A row's status as an array of device ids, empty for a row with none:
// rowStatusIds({ status: 'desk-lamp' }) -> ['desk-lamp']
function rowStatusIds(row) {
  if (row.status === undefined) {
    return [];
  }
  if (Array.isArray(row.status)) {
    return row.status;
  }
  return [row.status];
}

// Does the row ask for the status refresh itself (refresh: true)?
function rowStatusRefresh(row) {
  return row.refresh === true;
}

// A button or dropdown row's template options with the row's status icons added, their
// kind when the row names one, and its status refresh when it asks for one:
// rowTemplateOptions({ template: { buttonId: 'btn-br-bed' }, status: 'bed' })
//   -> { buttonId: 'btn-br-bed', statusIds: ['bed'] }
function rowTemplateOptions(row) {
  const statusIds = rowStatusIds(row);
  const templateOptions = { ...row.template, statusIds: statusIds };
  if (row.statusKind !== undefined) {
    templateOptions.statusKind = row.statusKind;
  }
  if (rowStatusRefresh(row)) {
    templateOptions.statusRefresh = true;
  }
  return templateOptions;
}

// one row's markup: rowTemplate(config, { kind: 'sep' }) -> '<p class="grid-sep"></p>'
function rowTemplate(config, row) {
  switch (row.kind) {
    case 'power':
      return powerButtonTemplate(row.cmd, row.icon, row.label, rowStatusIds(row),
        rowStatusRefresh(row));
    case 'volume':
      return volumeButtonsTemplate(config.key);
    case 'sep':
      return '<p class="grid-sep"></p>';
    case 'button':
      return gridButtonTemplate(rowTemplateOptions(row));
    case 'dropdown':
      return dropdownButtonTemplate(rowTemplateOptions(row));
    default:
      throw new Error(`roomgrid: unknown row kind ${row.kind}`);
  }
}

// The room's grid: every row's markup in row order, in the grid's <div>.
// roomGridTemplate(BEDROOM_CONFIG, BEDROOM_DEVICES) -> '<div>...</div>'
export function roomGridTemplate(config, rows) {
  const parts = rows.map(row => rowTemplate(config, row));
  return `
<div>
  ${parts.join('\n  ')}
</div>`;
}

// Registers every row's listeners: each power row's menu (powerListeners(), which takes
// the rows as they are), each button and dropdown row's press, and the volume cluster's
// handlers when the grid has one. Call once at module load:
// registerRoomGrid(BEDROOM_CONFIG, BEDROOM_DEVICES)
export function registerRoomGrid(config, rows) {
  const listeners = {};
  const powerRows = [];
  let hasVolumeCluster = false;
  rows.forEach(row => {
    if (row.kind === 'power') {
      powerRows.push(row);
    }
    if (row.kind === 'volume') {
      hasVolumeCluster = true;
    }
    const hasPress = row.kind === 'button' || row.kind === 'dropdown';
    if (hasPress) {
      listeners[row.template.buttonId] = row.press;
    }
  });
  Object.assign(listeners, powerListeners(powerRows));
  registerListeners(listeners);
  if (hasVolumeCluster) {
    registerListeners(volumeButtonListeners(config));
  }
}

//// the room status ////

// Device status icons on the room's buttons. A button that names a device of the
// room's status (a grid row's status, above) shows a status icon in its upper
// right corner, drawn by the button templates (statusIconsTemplate(), status.js). This
// reads the room on screen with one request, /api/<room>/status, which answers every
// device as an array, and paints each device's icon: green on, black off, red an error,
// and for a player on its way to playing, starting.
// The reading, its timing, its retries and its failure reports are the shared status
// refresher's (status.js); this adds the room on screen and the HVAC field.
// new RoomStateManager(onHvac, roomRoute); showStatus() reads the room and re-arms
// every REFRESH_INTERVAL seconds, hideStatus() stops, restartStatus() reads the room
// just switched to, destroy() ends the instance. Each read hands onHvac the reply's HVAC
// field ({ running, sensor, reply }), or null when the read failed. refreshSoon() reads
// again shortly after something was picked in a menu.

// The room's status scope: the room group is drawn with it (statusScopeAttribute() in
// main.js), so the room's status paints the icons of the room's grid alone.
export const ROOM_STATUS_SCOPE = 'room';
// a room's status command, below its route: /api/<room>/status
const ROOM_STATUS_COMMAND = 'status';

export class RoomStateManager extends StatusRefresher {

  constructor(onHvac, roomRoute) {
    super(ROOM_STATUS_SCOPE);
    this.onHvac = onHvac;
    // () => the API route of the room on screen ('livingrm'), its status at /api/<room>/status
    this.roomRoute = roomRoute;
  }

  // Reads the room on screen with one request and answers the room it was read for with
  // its reply, { roomRoute, reply }, or null when the request failed.
  async readStatus(quietRequest) {
    const roomRoute = this.roomRoute();
    const reply = await sendCmd(roomRoute, ROOM_STATUS_COMMAND, '', { quiet: quietRequest });
    if (reply === null) {
      return null;
    }
    return { roomRoute: roomRoute, reply: reply };
  }

  // Shows a room's reading: its HVAC field on the HVAC button, and its devices on
  // their icons.
  showReading(reading) {
    this.showHvac(reading.reply.HVAC);
    // a room turned away from while it was read has no icons on the page
    if (reading.roomRoute === this.roomRoute()) {
      this.showDevices(`the ${reading.roomRoute} status`, reading.reply.devices);
    }
  }

  // The read itself failed: the HVAC button shows its alert and every icon turns red.
  showReadFailure() {
    this.showHvac(null);
    super.showReadFailure();
  }

  // hands the reply's HVAC field to onHvac; one missing from the reply counts as failed
  showHvac(hvac) {
    let reading = null;
    if (hvac) {
      reading = hvac;
    }
    this.onHvac(reading);
  }
}

//// the room selector ////

// The top bar's room selector drawn as a cube with a room name on each face.
// Swiping the name left turns the cube to the next room, right to the previous one, wrapping
// round; a tap still reaches the page's click listener, which opens the room menu.
//   roomCubeTemplate(['Living Room', 'Bedroom', 'Bathroom'])  the cube's markup, put inside
//     #room_anchor; its front face is #current-room-label, which selectRoom() names
//   new RoomSwipe('room_anchor', { neighbourName, onTurn, onRest }) then .activate() to bind,
//     .cancelRest() to drop a rest still to come, .destroy() to unbind:
//     neighbourName(step)  the name of the room step places from the current one (1 or -1)
//     onTurn(step)         a turn landed: step 1 for the next room, -1 for the previous
//     onRest()             ROOM_REST_MS (opts.js) passed after the last turn with no new swipe: the user
//                          has stopped on a room

const DRAG_THRESHOLD_PX = 3;
// a release turns the cube once the drag is this share of a face's width
const TURN_SHARE = 0.3;
// or once the drag was this fast, whatever its length
const FLICK_PX_PER_MS = 0.5;
// the turn's settle, also handed to roomswipe.css as --cube-settle
const SETTLE_MS = 220;
const CLICK_BLOCK_MS = 300; // a swipe swallows the click that follows it
const QUARTER_TURN_DEG = 90;

// The cube: the front face (the room on show) and the side face (the room turning in), over
// an invisible copy of every room's name in the same grid cell, so the cube is always the
// widest name wide and its faces turn about one depth.
export function roomCubeTemplate(roomNames) {
  const sizers = roomNames.map(name =>
    `<span class="room-cube__sizer" aria-hidden="true">${name}</span>`).join('');
  return `
      <span id="current-room-label" class="room-cube__face room-cube__front"></span>
      <span class="room-cube__face room-cube__side" aria-hidden="true"></span>
      ${sizers}`;
}

export class RoomSwipe {

  // finds the cube's faces; see the top of this file
  constructor(anchorId, callbacks) {
    this.anchor = document.getElementById(anchorId);
    this.front = this.anchor.querySelector('.room-cube__front');
    this.side = this.anchor.querySelector('.room-cube__side');
    this.neighbourName = callbacks.neighbourName;
    this.onTurn = callbacks.onTurn;
    this.onRest = callbacks.onRest;
    this.drag = null;
    this.faceWidth = 1;
    // the room the side face shows: -1 the previous, 1 the next
    this.sideStep = 0;
    this.frameId = null;
    this.settleTimer = null;
    this.restTimer = null;
    this.turnPending = false;
    this.blockNextClick = false;
    this.clickBlockTimeout = null;
    this.anchor.style.setProperty('--cube-settle', `${SETTLE_MS}ms`);
    this.placeFaces(0);
  }

  // binds the cube's events
  activate() {
    this.anchor.addEventListener('pointerdown', this);
    this.anchor.addEventListener('pointermove', this);
    this.anchor.addEventListener('pointerup', this);
    this.anchor.addEventListener('pointercancel', this);
    // before the page's listener on document, so a swipe's click can be stopped
    this.anchor.addEventListener('click', this, true);
  }

  // unbinds the events and drops every timer
  destroy() {
    this.anchor.removeEventListener('pointerdown', this);
    this.anchor.removeEventListener('pointermove', this);
    this.anchor.removeEventListener('pointerup', this);
    this.anchor.removeEventListener('pointercancel', this);
    this.anchor.removeEventListener('click', this, true);
    if (this.frameId) cancelAnimationFrame(this.frameId);
    clearTimeout(this.settleTimer);
    clearTimeout(this.restTimer);
    clearTimeout(this.clickBlockTimeout);
    this.drag = null;
  }

  // routes the bound events
  handleEvent(event) {
    switch (event.type) {
      case 'pointerdown': this.onPointerDown(event); break;
      case 'pointermove': this.onPointerMove(event); break;
      case 'pointerup': this.onPointerUp(event); break;
      case 'pointercancel': this.onPointerCancel(event); break;
      case 'click': this.onClick(event); break;
    }
  }

  // A press: follows the pointer. A press while the cube settles is ignored, so a turn
  // always lands before the next starts.
  onPointerDown(event) {
    if (event.button !== 0 && event.pointerType === 'mouse') return;
    if (this.settleTimer) return;
    // the user is still on the selector, so the room is not settled on yet
    clearTimeout(this.restTimer);
    this.blockNextClick = false;
    clearTimeout(this.clickBlockTimeout);
    this.drag = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startTime: performance.now(),
      deltaX: 0,
      progress: 0,
      moved: false
    };
    this.anchor.setPointerCapture(event.pointerId);
  }

  // A drag: turns the cube with the pointer, once per frame. A drag of a face's width to
  // the left is progress -1, to the right 1.
  onPointerMove(event) {
    if (!this.drag || event.pointerId !== this.drag.pointerId) return;
    const deltaX = event.clientX - this.drag.startX;
    if (!this.drag.moved && Math.abs(deltaX) <= DRAG_THRESHOLD_PX) return;
    if (!this.drag.moved) {
      this.drag.moved = true;
      removeDropdowns();
      this.measureFace();
      // the room may have changed since the side face was named (a turn, the room menu)
      this.sideStep = 0;
    }
    const share = deltaX / this.faceWidth;
    this.drag.deltaX = deltaX;
    this.drag.progress = Math.max(-1, Math.min(1, share));
    if (this.frameId) return;
    this.frameId = requestAnimationFrame(() => {
      this.frameId = null;
      if (this.drag) {
        this.placeFaces(this.drag.progress);
      }
    });
  }

  // A release: a tap is left to the click that follows; a swipe far or fast enough turns
  // the cube, a shorter one springs back, and either swallows its click.
  onPointerUp(event) {
    if (!this.drag || event.pointerId !== this.drag.pointerId) return;
    const ended = this.endDrag();
    if (!ended.moved) {
      this.armRest();
      return;
    }
    this.blockNextClick = true;
    this.clickBlockTimeout = setTimeout(() => {
      this.blockNextClick = false;
    }, CLICK_BLOCK_MS);
    const elapsedMs = Math.max(1, performance.now() - ended.startTime);
    const speed = Math.abs(ended.deltaX) / elapsedMs;
    const farEnough = Math.abs(ended.progress) >= TURN_SHARE;
    const flicked = speed >= FLICK_PX_PER_MS && ended.progress !== 0;
    let target = 0;
    if (farEnough || flicked) {
      target = Math.sign(ended.progress);
    }
    this.settle(target);
  }

  // the browser took the pointer (an upright scroll): springs back
  onPointerCancel(event) {
    if (!this.drag || event.pointerId !== this.drag.pointerId) return;
    this.endDrag();
    this.settle(0);
  }

  // a click: stopped when a swipe just ended, otherwise left for the room menu
  onClick(event) {
    if (!this.blockNextClick) return;
    event.preventDefault();
    event.stopPropagation();
    this.blockNextClick = false;
    clearTimeout(this.clickBlockTimeout);
  }

  // ends the drag and hands back what it was
  endDrag() {
    const ended = this.drag;
    this.drag = null;
    if (this.frameId) {
      cancelAnimationFrame(this.frameId);
      this.frameId = null;
    }
    return ended;
  }

  // Animates the cube to target (0 back, -1 / 1 a quarter turn) and, on a turn, hands it
  // on: a drag to the left (-1) brings in the next room (step 1). The faces then go back
  // to rest as onTurn() names the front face, in the same frame, so nothing jumps.
  settle(target) {
    this.anchor.classList.add('room-cube--settling');
    this.placeFaces(target);
    this.settleTimer = setTimeout(() => {
      this.settleTimer = null;
      this.anchor.classList.remove('room-cube--settling');
      this.placeFaces(0);
      if (target !== 0) {
        this.turnPending = true;
        const step = -target;
        this.onTurn(step);
      }
      this.armRest();
    }, SETTLE_MS);
  }

  // books onRest() for a turn not yet rested on
  armRest() {
    if (!this.turnPending) return;
    clearTimeout(this.restTimer);
    this.restTimer = setTimeout(() => {
      this.restTimer = null;
      this.turnPending = false;
      this.onRest();
    }, ROOM_REST_MS);
  }

  // drops a rest still to come: the room was picked another way and read already
  cancelRest() {
    clearTimeout(this.restTimer);
    this.restTimer = null;
    this.turnPending = false;
  }

  // The face's width, and half of it as the depth the faces turn about. Measured as a
  // drag starts, so a new page width or font is taken up.
  measureFace() {
    const faceWidth = this.front.offsetWidth;
    this.faceWidth = Math.max(1, faceWidth);
    const depth = this.faceWidth / 2;
    this.anchor.style.setProperty('--cube-depth', `${depth}px`);
  }

  // Turns both faces to progress: the front face by progress quarter turns, and the side
  // face, carrying the room coming in, a quarter turn behind it on the side it comes from.
  // progress 0 shows the front face alone.
  placeFaces(progress) {
    if (progress !== 0) {
      const incomingStep = -Math.sign(progress);
      this.showSideRoom(incomingStep);
    }
    let sideOffset = 1;
    if (this.sideStep === -1) {
      sideOffset = -1;
    }
    const frontAngle = progress * QUARTER_TURN_DEG;
    const sideTurns = progress + sideOffset;
    const sideAngle = sideTurns * QUARTER_TURN_DEG;
    this.placeFace(this.front, frontAngle);
    this.placeFace(this.side, sideAngle);
  }

  // names the side face for the room step places away, when it shows another
  showSideRoom(step) {
    if (this.sideStep === step) return;
    this.sideStep = step;
    this.side.textContent = this.neighbourName(step);
  }

  // turns one face to angle degrees, darkening it as it turns away: 0 faces the user
  placeFace(face, angleDeg) {
    const angleRad = angleDeg * Math.PI / 180;
    const facing = Math.max(0, Math.cos(angleRad));
    face.style.setProperty('--face-angle', `${angleDeg}deg`);
    face.style.setProperty('--face-light', facing.toFixed(3));
  }
}
