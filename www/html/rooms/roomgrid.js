// Automate - room grid builder: draws a room's button grid and registers its listeners
// from one table of device rows, so adding a device to a room is adding one row.
//
// A room module lists its grid as rows, in grid order:
//   { kind: 'power', route: 'bedrm/hub', cmd: 'brlamp1', icon: 'fad fa-lamp-desk', label: 'Dresser',
//     status: 'desk-lamp' }
//     a power menu button (powerButtonTemplate / showPowerMenu); route is the device's
//     API route, cmd the command its menu reads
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
// roomstate.js paints with every read of the room: status: 'desk-lamp', or
// status: ['floor-lamp', 'floor-accent'] for two devices on one icon, split down the
// middle: the first its left half, the second its right. A button or dropdown row with
// one status may also name a statusKind, which draws its icon that kind's way in the
// dot's place (STATUS_ICON_KINDS in utils.js): status: 'relax', statusKind: 'playback'
// is a player's, a green play while it plays and nothing while stopped, and
// status: 'ambient', statusKind: 'leds' a set of LEDs', a green play while an effect
// runs, the green dot while lit with none running and the black dot while off.
//
// A pick in the menu of a button with a status has the room's status read again soon
// after (reportStatusPick() in dropdowns.js). A row with no status joins in with
// refresh: true: a power or dropdown row for the items in its menu, a button row for
// its own press: { kind: 'button', template: { ... }, press, refresh: true }
//
// The room's config.template calls roomGridTemplate(config, rows), and the module calls
// registerRoomGrid(config, rows) once at load, beside the rows.

import { registerListeners, gridButtonTemplate, dropdownButtonTemplate } from '../core/utils.js';
import { volumeButtonsTemplate, volumeButtonListeners } from '../core/volctrl.js';
import { powerButtonTemplate, powerListeners } from '../core/dropdowns.js';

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

// Registers every row's listeners: each power row's menu (one powerListeners() call per
// route), each button and dropdown row's press, and the volume cluster's handlers when
// the grid has one. Call once at module load: registerRoomGrid(BEDROOM_CONFIG, BEDROOM_DEVICES)
export function registerRoomGrid(config, rows) {
  const listeners = {};
  // the power rows' menu commands, grouped by their device's route
  const powerNamesByRoute = new Map();
  let hasVolumeCluster = false;
  rows.forEach(row => {
    if (row.kind === 'power') {
      const routeNames = powerNamesByRoute.get(row.route) || [];
      routeNames.push(row.cmd);
      powerNamesByRoute.set(row.route, routeNames);
    }
    if (row.kind === 'volume') {
      hasVolumeCluster = true;
    }
    const hasPress = row.kind === 'button' || row.kind === 'dropdown';
    if (hasPress) {
      listeners[row.template.buttonId] = row.press;
    }
  });
  powerNamesByRoute.forEach((routeNames, route) => {
    Object.assign(listeners, powerListeners(route, routeNames));
  });
  registerListeners(listeners);
  if (hasVolumeCluster) {
    registerListeners(volumeButtonListeners(config));
  }
}
