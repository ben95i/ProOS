// Automate - bedroom: button grid and what it opens (bed adjustment window, bed
// lights menu, relax sounds menu, power menus, the amp's volume and inputs).

import { registerListeners, sendCmd, requestThrottle, promptWindow,
  onButtons, gridButtonTemplate, closeButtonTemplate, windowTitleTemplate,
  onDemandModule, menuRow, indicator, isNumeric, replyFields } from '../core/utils.js';
import { spinnerIds, showRelaxMenu, RELAX_STATUS_ID, openDeviceMenu, inputMenuRows,
  menuErrorRow, showInputMenu, removeDropdowns, INPUT_ICONS, PLAYING_INDICATOR,
  COLOR_PICKER_ROW } from '../core/dropdowns.js';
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

// The ambient lights: bed_leds is the command that reads their state and, with _set,
// sets their brightness, and names their menu and its button's spinner
const BED_LEDS_MENU = 'bed_leds';
const BED_LEDS_OFF = 'bed_leds_off';
const BED_LEDS_PAUSE = 'bed_leds_pause';
// the Ambient menu's Picker row, which openBedColors() is registered for
const BED_LEDS_PICKER_ID = 'bed_leds-colorprompt';

// The ambient lights' effects in menu order, [command, name]: the command starts the
// effect, and is what the lights' state names it as while it is the one shown.
const AMBIENT_EFFECTS = [
  ['bed_leds_rb', 'Rainbow'],
  ['bed_leds_au', 'Aurora'],
  ['bed_leds_st', 'Stars'],
  ['bed_leds_cm', 'Comet'],
  ['bed_leds_rp', 'Ripples'],
  ['bed_leds_cy', 'Cycle'],
  ['bed_leds_sw', 'Sweep']
];

// a field of the lights' state that is 1 or 0 (lit, running) while it is 1
const AMBIENT_FLAG_ON = '1';
const AMBIENT_FLAG_OFF = '0';
// what the state's shown field holds, in place of an effect's command, while the lights
// hold a colour, as the bed board itself gives it
const AMBIENT_SHOWN_COLOR = 'c';
// The state the menu is drawn from when the lights' own cannot be read: it cannot tell
// what they do, so it offers Off and Pause, marks no row, and leaves the slider out.
const AMBIENT_STATE_UNKNOWN = {
  lit: true,
  level: null,
  shown: '',
  running: true
};
const BEDROOM_INPUT_MENU = 'brinpmenu';
const BEDROOM_INPUT_SPINNER = 'ampinp';

// the Bed button's icon, which its window's title repeats
const BED_ICON = 'fad fa-bed-alt';

// The room's grid, one row per device (roomgrid.js), in grid order. A row's status names
// the device of the room's status (nodeapi/bedrm.js, bedroomStatus()) whose status icon
// its button shows. A pick in such a button's menu has the status read again soon, but
// for the Ambient menu's Picker, which only opens the colour picker (a COLOR_PICKER_ROW,
// dropdowns.js).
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
      menuClass: 'dd-button'
    },
    press: () => showAmbientMenu()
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
// the Ambient menu's Picker row, drawn with this id each time the menu opens
registerListeners({
  [BED_LEDS_PICKER_ID]: () => openBedColors()
});

// The ambient lights' state from bed_leds' answer, which the API has decoded and checked
// (nodeapi/bedrm.js, decodeLightsState()), lit~level~shown~running, or null for an answer
// that is not one (an error's text, a failed request): lit is whether any light is lit,
// level the brightness 0-255 kept lit or off, shown the command of the effect selected
// (AMBIENT_EFFECTS), AMBIENT_SHOWN_COLOR or "0" for nothing, and running whether that effect is
// animating rather than paused.
// ambientState('1~233~bed_leds_au~1')
//   -> { lit: true, level: '233', shown: 'bed_leds_au', running: true }
function ambientState(reply) {
  const [lit, level, shown, running] = replyFields(reply);
  if (isNumeric(lit) !== true || isNumeric(level) !== true || isNumeric(running) !== true) {
    return null;
  }
  return {
    lit: lit === AMBIENT_FLAG_ON,
    level: level,
    shown: shown,
    running: running === AMBIENT_FLAG_ON
  };
}

// The effects as inputMenuRows() takes its choices, each selected while the lights'
// state names its command: -> [{ code: 'bed_leds_rb', cmd: 'bed_leds_rb', label: 'Rainbow' }, ...]
function ambientEffectChoices() {
  return AMBIENT_EFFECTS.map(([effectCommand, effectName]) => {
    return {
      code: effectCommand,
      cmd: effectCommand,
      label: effectName
    };
  });
}

// The effects' rows, each starting its effect, with the indicator of what the lights do:
// a green play on the effect that is running, a green dot on one paused with the lights
// still lit, and a black dot on every other.
function ambientEffectRows(state) {
  const effectChoices = ambientEffectChoices();
  if (state.running) {
    return inputMenuRows(BED_ROUTE, state.shown, effectChoices, PLAYING_INDICATOR);
  }
  if (state.lit) {
    return inputMenuRows(BED_ROUTE, state.shown, effectChoices, indicator(true));
  }
  // nothing lit: no effect is marked
  return inputMenuRows(BED_ROUTE, '', effectChoices);
}

// The Ambient menu's rows for a state (ambientState()): Off while the lights are on
// (lit, or an effect running through a dark frame), Pause while an effect is running,
// the brightness slider, kept lit or off, the Picker, its palette green while the lights
// show a colour, and the effects.
function ambientMenuRows(state) {
  let rows = '';
  const isOn = state.lit || state.running;
  if (isOn) {
    rows += menuRow(`cmd~${BED_ROUTE}~${BED_LEDS_OFF}`, 'off', 'Off');
  }
  if (state.running) {
    rows += menuRow(`cmd~${BED_ROUTE}~${BED_LEDS_PAUSE}`, 'pause', 'Pause');
  }
  if (state.level !== null) {
    rows += menuRow(`${state.level}~${BED_ROUTE}~${BED_LEDS_MENU}`, 'slider', '');
  }
  const isColorShown = state.lit && state.shown === AMBIENT_SHOWN_COLOR;
  let pickerFlag = AMBIENT_FLAG_OFF;
  if (isColorShown) {
    pickerFlag = AMBIENT_FLAG_ON;
  }
  rows += menuRow(`${pickerFlag}~${BED_LEDS_PICKER_ID}`, COLOR_PICKER_ROW, 'Picker');
  rows += ambientEffectRows(state);
  return rows;
}

// Ambient: one request reads the lights' state (bed_leds), and every row is drawn from
// it. An answer that is no state shows Error over the rows of AMBIENT_STATE_UNKNOWN, so
// the lights can still be turned off or given an effect.
function showAmbientMenu() {
  openDeviceMenu({
    menu: `${BED_LEDS_MENU}-menu`,
    spinner: BED_LEDS_MENU,
    target: BED_ROUTE,
    cmd: BED_LEDS_MENU,
    build: (reply) => {
      const state = ambientState(reply);
      if (state === null) {
        return menuErrorRow(BED_LEDS_MENU) + ambientMenuRows(AMBIENT_STATE_UNKNOWN);
      }
      return ambientMenuRows(state);
    }
  });
}

// the Ambient menu's Picker row: the colour prompt for the ambient lights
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
