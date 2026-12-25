// Automate - room grid builder: draws a room's button grid and registers its listeners
// from one table of device rows, so adding a device to a room is adding one row.
//
// A room module lists its grid as rows, in grid order:
//   { kind: 'power', route: 'bedrm/hub', cmd: 'brlamp1', icon: 'fad fa-lamp-desk', label: 'Dresser' }
//     a power menu button (powerButtonTemplate / showPowerMenu); route is the device's
//     API route, cmd the command its menu reads
//   { kind: 'volume' }  the room's volume cluster (volctrl.js), from the config's key
//   { kind: 'sep' }     a grid separator line
//   { kind: 'button', template: { buttonId, icon, label }, press }
//     a plain grid button; template is gridButtonTemplate()'s options, press its handler
//   { kind: 'dropdown', template: { buttonId, icon, label, menuId, ... }, press }
//     a dropdown button; template is dropdownButtonTemplate()'s options, press its handler
//
// The room's config.template calls roomGridTemplate(config, rows), and the module calls
// registerRoomGrid(config, rows) once at load, beside the rows.

import { registerListeners, gridButtonTemplate, dropdownButtonTemplate } from './utils.js';
import { volumeButtonsTemplate, volumeButtonListeners } from './volctrl.js';
import { powerButtonTemplate, powerListeners } from './dropdowns.js';

// one row's markup: rowTemplate(config, { kind: 'sep' }) -> '<p class="grid-sep"></p>'
function rowTemplate(config, row) {
  switch (row.kind) {
    case 'power':
      return powerButtonTemplate(row.cmd, row.icon, row.label);
    case 'volume':
      return volumeButtonsTemplate(config.key);
    case 'sep':
      return '<p class="grid-sep"></p>';
    case 'button':
      return gridButtonTemplate(row.template);
    case 'dropdown':
      return dropdownButtonTemplate(row.template);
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
