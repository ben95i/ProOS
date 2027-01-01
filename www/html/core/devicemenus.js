// Automate - device menus: a button's menu that asks its device for its state and
// draws its rows from the answer (openDeviceMenu()), the input and power menus built
// on it, and the Error and Offline rows they share. Every menu's rows are row objects
// (dropdowns.js). A menu of one feature alone is in that feature's module (the bedroom's
// Ambient and Relax menus in bedrm.js, the Pixels' in pixels.js).

import { cleanString, isNumeric, splitByDelimiter, indicator } from './utils.js';
import { sendCmd } from './api.js';
import { setSpinner, dropdownButtonTemplate, spinnerIds } from './buttons.js';
import { openDropdown, drawMenu, removeDynMenus, beginMenuRequest,
  menuRequestCurrent } from './dropdowns.js';

//// rows the device menus share ////

// the one red row a menu shows for an answer it cannot read
export function menuErrorRow() {
  return {
    kind: 'item',
    label: 'Error',
    indicator: 'redind'
  };
}

// the one black row a menu shows while its device is off
export function menuOfflineRow() {
  return {
    kind: 'item',
    label: 'Offline',
    indicator: indicator(false)
  };
}

// The icon an amp's input shows before its label, by the input's label. Both amp rooms'
// inputs (HIFI_INPUTS, BEDROOM_INPUTS) take theirs from here.
export const INPUT_ICONS = {
  Auto: 'fad fa-random',
  USB: 'fad fa-computer-speaker',
  Phono: 'fad fa-turntable',
  Optical: 'fad fa-tv-music',
  Coaxial: 'fab fa-raspberry-pi',
  Aux: 'fad fa-cassette-tape'
};

// One row per choice, [{ code, cmd, label, value, icon }], marked on the one whose code
// the device answered (selectedCode), each sending its cmd with its value when it has
// one. selectedIndicator is the selected row's indicator type when it is not green.
export function inputMenuRows(target, selectedCode, choices, selectedIndicator = indicator(true)) {
  const rows = [];
  choices.forEach(choice => {
    let rowIndicator = indicator(false);
    if (selectedCode == choice.code) {
      rowIndicator = selectedIndicator;
    }
    rows.push({
      kind: 'item',
      label: choice.label,
      icon: choice.icon,
      indicator: rowIndicator,
      send: {
        route: target,
        command: choice.cmd,
        value: choice.value
      }
    });
  });
  return rows;
}

//// device menus ////

// Opens a device menu with the button's spinner turning, asks the device's route
// (config.target) for its state (config.cmd) and draws the rows config.build(reply)
// answers, none for a menu left empty. See www/CLAUDE.md, *Dynamic menus*.
export function openDeviceMenu(config) {
  if (!openDropdown(config.menu)) {
    return;
  }
  let spinnerName = config.menu;
  if (config.spinner) {
    spinnerName = config.spinner;
  }
  const { textId, spinnerId } = spinnerIds(spinnerName);
  setSpinner(textId, spinnerId, true);
  const token = beginMenuRequest();
  sendCmd(config.target, config.cmd).then((data) => {
    let reply = data;
    if (typeof data === 'string') {
      reply = cleanString(data);
    }
    const rows = config.build(reply);
    setSpinner(textId, spinnerId, false);
    // another menu opened meanwhile: drawing would wipe its rows
    if (!menuRequestCurrent(token)) {
      return;
    }
    if (rows.length === 0) {
      removeDynMenus();
      return;
    }
    drawMenu(rows, config.menu);
  });
}

// An amp's input menu, green on the live input. config: menu, target, cmd, spinner, as
// openDeviceMenu() takes them, plus offCode (the amp's answer while off) and inputs
// (as inputMenuRows() takes them).
export function showInputMenu(config) {
  openDeviceMenu({
    menu: config.menu,
    target: config.target,
    cmd: config.cmd,
    spinner: config.spinner,
    build: (reply) => {
      if (isNumeric(reply) !== true) {
        return [menuErrorRow()];
      }
      if (Number(reply) === config.offCode) {
        return [menuOfflineRow()];
      }
      return inputMenuRows(config.target, reply, config.inputs);
    }
  });
}

//// power menus ////

// The row a PC's menu shows in place of its switch while the PC wakes or goes to sleep,
// by what the API answers for its state (pingSwitchedDevice() in nodeapi/rooms.js). Each
// opening of the menu asks again.
const POWER_CHANGE_ROWS = {
  'waking': { label: 'Waking...', icon: 'fad fa-sunrise' },
  'sleeping': { label: 'Sleeping...', icon: 'fad fa-moon' }
};

// The sliders a power menu object, which a room's grid row of kind 'power' is, may name
// under its switch: one always there, and one there only while the device answers a
// level. See www/CLAUDE.md, *Dynamic menus*.
// { route: 'livingrm/lamp', cmd: 'wl1_dual', slider: 'always' }
const POWER_SLIDER_ALWAYS = 'always';
const POWER_SLIDER_WHILE_ON = 'while-on';
const POWER_SLIDERS = [POWER_SLIDER_ALWAYS, POWER_SLIDER_WHILE_ON];

// the id of a power menu's button: powerButtonId('brlamp1') -> 'btn-power-brlamp1'
function powerButtonId(name) {
  return `btn-power-${name}`;
}

// A power menu's button and dropdown, with the status icons of the devices named in
// statusIds (none by default). statusRefresh true has a pick in the menu of a button
// with no status icon read the room's status again all the same:
// powerButtonTemplate('brlamp1', 'fad fa-lamp-desk', 'Dresser', ['desk-lamp'])
export function powerButtonTemplate(name, icon, label, statusIds = [], statusRefresh = false) {
  return dropdownButtonTemplate({
    buttonId: powerButtonId(name),
    icon: icon,
    label: label,
    ...spinnerIds(name),
    statusIds: statusIds,
    statusRefresh: statusRefresh,
    menuId: `${name}-menu`
  });
}

// Handlers for the buttons of power menus, in the shape registerListeners() takes. A
// power menu naming a slider that is none of POWER_SLIDERS is a mistake in its row, and
// throws as the page loads rather than drawing a menu without its slider.
// powerListeners([{ route: 'bedrm/hub', cmd: 'brmacs' }])
//   -> { 'btn-power-brmacs': () => showPowerMenu({ route: 'bedrm/hub', cmd: 'brmacs' }) }
export function powerListeners(powerMenus) {
  const listeners = {};
  powerMenus.forEach(powerMenu => {
    const namesSlider = powerMenu.slider !== undefined;
    if (namesSlider && !POWER_SLIDERS.includes(powerMenu.slider)) {
      throw new Error(`power menu ${powerMenu.cmd}: unknown slider '${powerMenu.slider}'`);
    }
    listeners[powerButtonId(powerMenu.cmd)] = () => showPowerMenu(powerMenu);
  });
  return listeners;
}

// A power menu's slider row at a level, sending its level as <cmd>_set. whileOn true
// has the row go when the menu's switch is turned off.
function powerSliderRow(powerMenu, level, whileOn) {
  const row = {
    kind: 'slider',
    level: level,
    send: {
      route: powerMenu.route,
      command: `${powerMenu.cmd}_set`
    }
  };
  if (whileOn) {
    row.whileOn = true;
  }
  return row;
}

// the colour a power menu's part row gives its icon while the part is on (dropdowns.css)
const PART_ON_ICON_CLASS = 'icon-green';

// The row of a power menu's part, a part of the device that is turned on and off apart
// from it (the bedroom PC's display): its label, then its icon in an indicator's place.
// The icon is green while on, a pick sending <part cmd>off, and in its own colours while
// off, a pick sending <part cmd>on.
// powerPartRow({ route: 'bedrm/pc', part: { label: 'Monitor', icon: 'fad fa-desktop',
//   cmd: 'brpc_display' } }, '1')
function powerPartRow(powerMenu, partState) {
  const partIsOn = partState == '1';
  let pickCommand = `${powerMenu.part.cmd}on`;
  let partIcon = powerMenu.part.icon;
  if (partIsOn) {
    pickCommand = `${powerMenu.part.cmd}off`;
    partIcon = `${powerMenu.part.icon} ${PART_ON_ICON_CLASS}`;
  }
  return {
    kind: 'item',
    label: powerMenu.part.label,
    endIcon: partIcon,
    whileOn: true,
    send: {
      route: powerMenu.route,
      command: pickCommand
    }
  };
}

// A power menu's rows from the fields of the device's answer: the switch while the state
// is on or off, the slider the menu names, and the part's row while the part's state is.
// No rows when there is nothing to draw.
// powerMenuRows({ route: 'livingrm/lamp', cmd: 'wl1_dual', slider: 'always' }, '1', '128')
function powerMenuRows(powerMenu, state, level, partState) {
  const rows = [];
  if (state == '1' || state == '0') {
    rows.push({
      kind: 'toggle',
      on: state == '1',
      send: {
        route: powerMenu.route,
        command: powerMenu.cmd
      }
    });
  }
  if (powerMenu.slider === POWER_SLIDER_WHILE_ON) {
    if (isNumeric(level)) {
      rows.push(powerSliderRow(powerMenu, level, true));
    }
  }
  if (powerMenu.slider === POWER_SLIDER_ALWAYS) {
    rows.push(powerSliderRow(powerMenu, level, false));
  }
  const namesPart = powerMenu.part !== undefined;
  if (namesPart && (partState == '1' || partState == '0')) {
    rows.push(powerPartRow(powerMenu, partState));
  }
  return rows;
}

// Opens a device's power menu: asks the power menu's route for the state its cmd reads
// (state~level~part state, the last two for a menu that names a slider or a part) and
// draws its rows from the answer, or Waking... / Sleeping... for a PC in between.
// showPowerMenu({ route: 'livingrm/lamp', cmd: 'wl1_dual', slider: 'always' })
export function showPowerMenu(powerMenu) {
  openDeviceMenu({
    menu: `${powerMenu.cmd}-menu`,
    spinner: powerMenu.cmd,
    target: powerMenu.route,
    cmd: powerMenu.cmd,
    build: (reply) => {
      const [state, levels] = splitByDelimiter(reply, '~');
      const [level, partState] = splitByDelimiter(levels, '~');
      const powerChange = POWER_CHANGE_ROWS[state];
      if (powerChange) {
        const powerChangeRow = {
          kind: 'item',
          label: powerChange.label,
          icon: powerChange.icon
        };
        return [powerChangeRow];
      }
      if (isNumeric(state) === false) {
        return [menuErrorRow()];
      }
      return powerMenuRows(powerMenu, state, level, partState);
    }
  });
}
