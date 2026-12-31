// Automate - bedroom: button grid and what it opens (bed adjustment window, bed
// lights menu, relax sounds menu, power menus, the amp's volume and inputs).

import { onDemandModule } from '../core/utils.js';
import { sendCmd, requestThrottle, isOfflineReply } from '../core/api.js';
import { registerListeners, promptWindow, onButtons, gridButtonTemplate,
  closeButtonTemplate, windowTitleTemplate, spinnerIds } from '../core/buttons.js';
import { statusIcon, statusIconState, showStatusIcon } from '../core/status.js';
import { reportException, reportNotConnected } from '../core/error.js';
import { RELAX_SOUNDS } from '../core/opts.js';
import { ledState, ledsShowColor, LED_STATE_UNKNOWN, ledPowerRows,
  ledEffectIndicator } from '../core/leds.js';
import { removeDropdowns, openDropdown, drawMenu } from '../core/dropdowns.js';
import { openDeviceMenu, menuErrorRow, showInputMenu,
  INPUT_ICONS } from '../core/devicemenus.js';
import { roomGridTemplate, registerRoomGrid } from '../core/rooms.js';

// the colour picker, loaded by its first use
const loadColorPrompt = onDemandModule(() => import('../core/colorprompt.js'), 'the colour picker');

// The room's API routes (nodeapi/bedrm.js), one per device below /api/bedrm/: the hub's
// relays and temperature, the bed's motor and the ambient lights, the PC and its display
// the amp and the relax sounds (both on the Bedroom Pi)
const ROOM_API_NAME = 'bedrm';
const HUB_ROUTE = `${ROOM_API_NAME}/hub`;
const BED_ROUTE = `${ROOM_API_NAME}/bed`;
const PC_ROUTE = `${ROOM_API_NAME}/pc`;
const AMP_ROUTE = `${ROOM_API_NAME}/amp`;
const RELAX_ROUTE = `${ROOM_API_NAME}/relax`;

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

// The ambient lights: bed_leds is the command that reads their state, and names their
// menu and its button's spinner
const BED_LEDS_MENU = 'bed_leds';
// the command the Ambient menu's slider sends its level with
const BED_LEDS_LEVEL_COMMAND = 'bed_leds_set';
// what a pick of the Ambient menu's Off and of its Pause row does (ledPowerRows())
const BED_LEDS_POWER_PICKS = {
  off: () => sendCmd(BED_ROUTE, 'bed_leds_off'),
  pause: () => sendCmd(BED_ROUTE, 'bed_leds_pause')
};
// the Ambient menu's Picker row, which openBedColors() is registered for, and the
// palette after its label, green while the lights show a colour
const BED_LEDS_PICKER_ID = 'bed_leds-colorprompt';
const BED_LEDS_PICKER_ICON = 'fad fa-palette';
const BED_LEDS_PICKER_ACTIVE_ICON = 'fad fa-palette icon-green';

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

const BEDROOM_INPUT_MENU = 'brinpmenu';
const BEDROOM_INPUT_SPINNER = 'ampinp';

// The relax sounds: their menu's id, the device of the room's status that is their
// player (nodeapi/bedrm.js), whose status icon the Relax button shows, the menu reads
// and its rows paint, the relax routes' answer when a command worked, and the icon
// after the label of the menu's Stop row
const RELAX_MENU = 'relaxmenu';
const RELAX_STATUS_ID = 'relax';
const RELAX_OK = 'OK';
const RELAX_STOP_ICON = 'fad fa-stop icon-red';

// the Bed button's icon, which its window's title repeats
const BED_ICON = 'fad fa-bed-alt';

// The room's grid, one row per device (rooms.js), in grid order. A row's status names
// the device of the room's status (nodeapi/bedrm.js, bedroomStatus()) whose status icon
// its button shows. A pick in such a button's menu has the status read again soon, but
// for the Ambient menu's Picker, which only opens the colour picker (its row's
// noStatusRefresh).
// The Ambient button's status is the ambient lights' LED state, drawn as a play while
// an effect runs, the green dot while lit with none running and the black dot while off
// (statusKind 'leds'). The Relax button's is the relax sounds' player, drawn as a play
// while it plays and nothing while stopped (statusKind 'playback').
const BEDROOM_DEVICES = [
  {
    kind: 'dropdown',
    status: 'ambient',
    statusKind: 'leds',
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
      menuId: RELAX_MENU,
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
  // the bedroom PC with its display, whose brightness the slider sets while the PC is on
  {
    kind: 'power',
    route: PC_ROUTE,
    cmd: 'brpc_dual',
    slider: 'while-on',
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

// The effects' rows, each starting its effect, with the indicator of what the lights do
// (ledEffectIndicator() in leds.js, shared with the Pixels' Effects menu): a
// green play on the effect that is running, a green dot on one paused with the lights
// still lit, and a black dot on every other.
function ambientEffectRows(state) {
  const rows = [];
  AMBIENT_EFFECTS.forEach(([effectCommand, effectName]) => {
    rows.push({
      kind: 'item',
      label: effectName,
      indicator: ledEffectIndicator(state, effectCommand),
      send: {
        route: BED_ROUTE,
        command: effectCommand
      }
    });
  });
  return rows;
}

// The Ambient menu's Picker row, its palette green while the lights show a colour. The
// row takes the id openBedColors() is registered for, so a pick opens the colour
// picker, and it is left out of the status refresh, as it only opens a window.
function ambientPickerRow(state) {
  let paletteIcon = BED_LEDS_PICKER_ICON;
  if (ledsShowColor(state)) {
    paletteIcon = BED_LEDS_PICKER_ACTIVE_ICON;
  }
  return {
    kind: 'item',
    label: 'Picker',
    id: BED_LEDS_PICKER_ID,
    endIcon: paletteIcon,
    noStatusRefresh: true
  };
}

// The Ambient menu's rows for an LED state (ledState() in leds.js): Off while
// the lights are on and Pause while an effect is running (ledPowerRows() in
// leds.js, shared with the Pixels' Controls menu), the brightness slider, kept
// lit or off, the Picker, its palette green while the lights show a colour, and the
// effects.
function ambientMenuRows(state) {
  const rows = ledPowerRows(state, BED_LEDS_POWER_PICKS);
  if (state.level !== null) {
    rows.push({
      kind: 'slider',
      level: state.level,
      send: {
        route: BED_ROUTE,
        command: BED_LEDS_LEVEL_COMMAND
      }
    });
  }
  rows.push(ambientPickerRow(state));
  rows.push(...ambientEffectRows(state));
  return rows;
}

// Ambient: one request reads the lights' state (bed_leds), which the API has decoded
// and checked (nodeapi/bedrm.js, decodeLightsState()), and every row is drawn from it;
// shown is the command of the effect selected (AMBIENT_EFFECTS), or the field for a
// colour or for nothing. An answer that is no state shows Error over the rows of
// LED_STATE_UNKNOWN (Off, Pause, the Picker and the effects, unmarked, with no slider),
// so the lights can still be turned off or given an effect.
function showAmbientMenu() {
  openDeviceMenu({
    menu: `${BED_LEDS_MENU}-menu`,
    spinner: BED_LEDS_MENU,
    target: BED_ROUTE,
    cmd: BED_LEDS_MENU,
    build: (reply) => {
      const state = ledState(reply);
      if (state === null) {
        const unknownRows = ambientMenuRows(LED_STATE_UNKNOWN);
        return [menuErrorRow(), ...unknownRows];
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

// Sends a relax command and reports any other answer than "OK": Not connected when the
// Bedroom Pi did not answer, otherwise the Pi's reason (a sound with no file, a player
// that did not start). What the player does is shown by the Relax button's status icon.
// sendRelax('play', { sound: 'rain' }); sendRelax('stop')
async function sendRelax(command, values = '') {
  const reply = await sendCmd(RELAX_ROUTE, command, values);
  // null: sendCmd() has reported the failure itself
  if (reply === null || reply === RELAX_OK) {
    return;
  }
  const what = `sending the relax command ${command}`;
  if (isOfflineReply(reply)) {
    reportNotConnected(what, 'No answer from the Bedroom Pi.');
    return;
  }
  reportException(what, String(reply));
}

// The Relax button's status icon, or null while the bedroom is not on the page
function relaxStatusIcon() {
  return statusIcon(RELAX_STATUS_ID);
}

// Shows what a row asks of the player on the Relax button's status icon the moment it
// is picked, 'starting' for a play and 'off' for a stop, ahead of the room status, which
// is read again soon after the pick and shows what the player did:
// showRelaxPick('starting')
function showRelaxPick(state) {
  const icon = relaxStatusIcon();
  if (icon) {
    showStatusIcon(icon, state);
  }
}

// Is there a sound to stop, by the Relax button's status icon: one playing or starting.
// With nothing read yet, or an error, the page cannot tell, so it says yes.
function relaxSoundToStop() {
  const icon = relaxStatusIcon();
  if (!icon) {
    return true;
  }
  const iconState = statusIconState(icon);
  return iconState !== 'off';
}

// The Relax menu's Stop row, which stops whatever is playing
function relaxStopRow() {
  return {
    kind: 'item',
    label: 'Stop',
    endIcon: RELAX_STOP_ICON,
    onPick: () => {
      showRelaxPick('off');
      sendRelax('stop');
    }
  };
}

// One sound's row of the Relax menu, which plays it: relaxSoundRow('rain', 'Rain')
function relaxSoundRow(sound, soundName) {
  return {
    kind: 'item',
    label: soundName,
    onPick: () => {
      showRelaxPick('starting');
      sendRelax('play', { sound: sound });
    }
  };
}

// Relax: one row per sound in RELAX_SOUNDS (opts.js), which plays it, under a Stop row
// while there is a sound to stop (relaxSoundToStop()). A pick shows on the Relax
// button's status icon at once (showRelaxPick()). Nothing is read to draw the menu:
// what the player does is on that status icon.
function showRelaxMenu() {
  if (!openDropdown(RELAX_MENU)) {
    return;
  }
  const rows = [];
  if (relaxSoundToStop()) {
    rows.push(relaxStopRow());
  }
  RELAX_SOUNDS.forEach(([sound, soundName]) => {
    rows.push(relaxSoundRow(sound, soundName));
  });
  drawMenu(rows, RELAX_MENU);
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
