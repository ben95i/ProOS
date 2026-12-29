// Automate - bedroom: button grid and what it opens (bed adjustment window, bed
// lights menu, relax sounds menu, power menus, the amp's volume and inputs).

import { registerListeners, sendCmd, requestThrottle, promptWindow,
  onButtons, gridButtonTemplate, closeButtonTemplate, windowTitleTemplate,
  onDemandModule, STATUS_NO_REFRESH_CLASS } from '../core/utils.js';
import { showPowerMenu, spinnerIds, showRelaxMenu, RELAX_STATUS_ID,
  showInputMenu, removeDropdowns, INPUT_ICONS, DRAWN_ROWS_FIRST_CLASS } from '../core/dropdowns.js';
import { roomGridTemplate, registerRoomGrid } from './roomgrid.js';

// the colour picker, loaded by its first use
const loadColorPrompt = onDemandModule(() => import('../core/colorprompt.js'), 'the colour picker');

// The room's API routes (nodeapi/bedrm.js), one per device below /api/bedrm/: the hub's
// relays and temperature, the bed's motor and the ambient lights, the PC and its display
// and the amp (on the Bedroom Pi); the relax sounds' routes are in dropdowns.js, with
// their menu
const ROOM_API_NAME = 'bedrm';
const HUB_ROUTE = `${ROOM_API_NAME}/hub`;
const BED_ROUTE = `${ROOM_API_NAME}/bed`;
const PC_ROUTE = `${ROOM_API_NAME}/pc`;
const AMP_ROUTE = `${ROOM_API_NAME}/amp`;

// The room's config. key names the room on the page; apiName its routes (its status at
// /api/bedrm/status, its scenes below /api/bedrm/scenes/). The amp counts its volume
// 0-192. climate, set, makes the room a source in the temperature window's Source menu:
// the hub's temperature~humidity.
export const BEDROOM_CONFIG = {
  key: 'br',
  apiName: ROOM_API_NAME,
  name: 'Bedroom',
  icon: 'fad fa-bed',
  voltarget: AMP_ROUTE,
  volmax: 192,
  climate: { target: HUB_ROUTE, cmd: 'roomth', fields: [0, 1] },
  template: bedroomGridTemplate
};

// Amp inputs in menu order; code is the amp's answer while that input is live, icon the
// one drawn before its label. cmd is the amp's own name for the input, so the icons go by
// label.
const BEDROOM_INPUTS = [
  {
    code: '2',
    cmd: 'opt-a',
    label: 'USB',
    icon: INPUT_ICONS.USB
  },
  {
    code: '3',
    cmd: 'coaxial',
    label: 'Coaxial',
    icon: INPUT_ICONS.Coaxial
  },
  {
    code: '1',
    cmd: 'opt-b',
    label: 'Optical',
    icon: INPUT_ICONS.Optical
  },
  {
    code: '4',
    cmd: 'aux',
    label: 'Aux',
    icon: INPUT_ICONS.Aux
  }
];

// the amp's answer in place of an input while off
const BEDROOM_AMP_OFF_CODE = 0;

// the ambient lights menu, which showPowerMenu() also fills with Off, Pause and a
// slider, above the rows written here
const BED_LEDS_MENU = 'bed_leds';
const BEDROOM_INPUT_MENU = 'brinpmenu';
const BEDROOM_INPUT_SPINNER = 'ampinp';

// the Bed button's icon, which its window's title repeats
const BED_ICON = 'fad fa-bed-alt';

// The room's grid, one row per device (roomgrid.js), in grid order. A row's status names
// the device of the room's status (nodeapi/bedrm.js, bedroomStatus()) whose status icon
// its button shows. A pick in such a button's menu has the status read again soon, but
// for the Ambient menu's Picker, which only opens the colour picker
// (STATUS_NO_REFRESH_CLASS), and its brightness slider (a 'slidercust' row, dropdowns.js).
// The Relax button's status is the relax sounds' player, drawn as a play while it plays
// and nothing while stopped (statusKind 'playback').
const BEDROOM_DEVICES = [
  {
    kind: 'dropdown',
    status: 'ambient',
    template: {
      buttonId: 'btn-menu-br-ambient',
      icon: 'fad fa-lightbulb-on',
      label: 'Ambient',
      ...spinnerIds(BED_LEDS_MENU),
      menuId: `${BED_LEDS_MENU}-menu`,
      menuClass: `dd-button ${DRAWN_ROWS_FIRST_CLASS}`,
      menuContent: `
      <a id="bed_leds-colorprompt" class="${STATUS_NO_REFRESH_CLASS}"> Picker<i class="fad fa-palette"></i></a>
      <a id="bed_leds-rainbow"> Rainbow</a>
      <a id="bed_leds-aurora"> Aurora</a>
      <a id="bed_leds-stars"> Stars</a>
      <a id="bed_leds-comet"> Comet</a>
      <a id="bed_leds-ripples"> Ripples</a>
      <a id="bed_leds-colorcycle"> Cycle</a>
      <a id="bed_leds-sweep"> Sweep</a>
    `
    },
    press: () => showPowerMenu(BED_ROUTE, BED_LEDS_MENU)
  },
  {
    kind: 'dropdown',
    status: RELAX_STATUS_ID,
    statusKind: 'playback',
    template: {
      buttonId: 'btn-dyn-relaxmenu',
      icon: 'fad fa-snooze',
      label: 'Relax',
      menuId: 'relaxmenu',
      menuClass: 'dd-button'
    },
    press: () => showRelaxMenu()
  },
  {
    kind: 'power',
    route: HUB_ROUTE,
    cmd: 'brlamp1',
    icon: 'fad fa-lamp-desk',
    label: 'Dresser',
    status: 'desk-lamp'
  },
  { kind: 'sep' },
  { kind: 'volume' },
  { kind: 'sep' },
  // the bedroom PC with its display
  {
    kind: 'power',
    route: PC_ROUTE,
    cmd: 'brpc_dual',
    icon: 'fad fa-tv-retro',
    label: 'TV',
    status: 'tv'
  },
  {
    kind: 'power',
    route: AMP_ROUTE,
    cmd: 'ampstate',
    icon: 'fad fa-waveform',
    label: 'Audio',
    status: 'amp'
  },
  {
    kind: 'button',
    template: {
      buttonId: 'btn-br-bed',
      icon: BED_ICON,
      label: 'Bed'
    },
    press: () => bedPrompt()
  },
  { kind: 'sep' },
  {
    kind: 'power',
    route: HUB_ROUTE,
    cmd: 'brmacs',
    icon: 'fad fa-computer-classic',
    label: 'Macs',
    status: 'macs'
  },
  {
    kind: 'dropdown',
    template: {
      buttonId: 'btn-show-br-amp',
      buttonClass: 'btm-padding',
      icon: 'fad fa-sliders-v',
      label: 'Inputs',
      ...spinnerIds(BEDROOM_INPUT_SPINNER),
      menuId: BEDROOM_INPUT_MENU
    },
    press: () => showBedroomAmpInput()
  },
  {
    kind: 'power',
    route: HUB_ROUTE,
    cmd: 'retropi',
    icon: 'fad fa-gamepad',
    label: 'RetroPi',
    status: 'retropi'
  }
];

// the room's button grid
function bedroomGridTemplate() {
  return roomGridTemplate(BEDROOM_CONFIG, BEDROOM_DEVICES);
}
registerRoomGrid(BEDROOM_CONFIG, BEDROOM_DEVICES);
// the Ambient menu's own rows
registerListeners({
  'bed_leds-colorprompt': () => openBedColors(),
  'bed_leds-rainbow':     () => sendCmd(BED_ROUTE, 'bed_leds_rb'),
  'bed_leds-colorcycle':  () => sendCmd(BED_ROUTE, 'bed_leds_cy'),
  'bed_leds-sweep':       () => sendCmd(BED_ROUTE, 'bed_leds_sw'),
  'bed_leds-stars':       () => sendCmd(BED_ROUTE, 'bed_leds_st'),
  'bed_leds-aurora':      () => sendCmd(BED_ROUTE, 'bed_leds_au'),
  'bed_leds-comet':       () => sendCmd(BED_ROUTE, 'bed_leds_cm'),
  'bed_leds-ripples':     () => sendCmd(BED_ROUTE, 'bed_leds_rp')
});

// the Ambient menu's Colors row: the colour prompt for the ambient lights
async function openBedColors() {
  const colorPromptModule = await loadColorPrompt();
  if (colorPromptModule) {
    colorPromptModule.openColorPrompt(BED_ROUTE, 'bed_leds_hex_set', 'Bed Lights');
  }
}

// Inputs: the amp's inputs, green on the live one
function showBedroomAmpInput() {
  showInputMenu({
    menu: BEDROOM_INPUT_MENU,
    target: AMP_ROUTE,
    cmd: 'inputstate',
    spinner: BEDROOM_INPUT_SPINNER,
    offCode: BEDROOM_AMP_OFF_CODE,
    inputs: BEDROOM_INPUTS
  });
}

/////// Bed Adjustment Window ///////

// the bed motor takes at most one step this often
const BED_ADJUST_THROTTLE_MS = 250;
const BED_PROMPT_ID = 'bed__prompt';

// separate throttles, so up and down each get their own window
const throttledBedUp = requestThrottle(() => {
  sendCmd(BED_ROUTE, 'bed_adj_up');
}, BED_ADJUST_THROTTLE_MS);

const throttledBedDown = requestThrottle(() => {
  sendCmd(BED_ROUTE, 'bed_adj_dwn');
}, BED_ADJUST_THROTTLE_MS);

// Opens the bed adjustment window: up, down and Close. A grid button leaves another
// button's menu open, so any is closed first.
function bedPrompt() {
  removeDropdowns();
  if (document.getElementById(BED_PROMPT_ID)) {
    return;
  }
  const bedWindow = promptWindow(BED_PROMPT_ID, `
    ${windowTitleTemplate({ icon: BED_ICON, text: 'Bed Adjustment' })}
    ${gridButtonTemplate({
      buttonId: 'bed__btn-up',
      icon: 'fad fa-arrow-up bed__icon',
      buttonClass: 'bed__btn'
    })}
    ${gridButtonTemplate({
      buttonId: 'bed__btn-down',
      icon: 'fad fa-arrow-down bed__icon',
      buttonClass: 'bed__btn'
    })}
    ${closeButtonTemplate({
      buttonId: 'bed__btn-close',
      onClose: () => closeBedPrompt(),
      buttonClass: 'bed__btn'
    })}
  `);
  // Close: takes the window down, dropping any up or down press still waiting, which would
  // otherwise go out after its window had gone
  function closeBedPrompt() {
    throttledBedUp.cancel();
    throttledBedDown.cancel();
    bedWindow.remove();
  }
  onButtons(bedWindow, (button) => {
    switch (button.id) {
      case 'bed__btn-up':
        throttledBedUp();
        break;
      case 'bed__btn-down':
        throttledBedDown();
        break;
    }
  });
}
