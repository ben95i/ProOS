// Automate - living room: button grid and the menus behind it (power menus, stereo volume
// and inputs, More...: subwoofer gain, low cut, volume limiter).

import { isNumeric, indicator } from '../core/utils.js';
import { spinnerIds } from '../core/buttons.js';
import { registerVolumeButtons, sendVolume, subwooferVolumeEnabled, subwooferVolumeMode,
  SUBWOOFER_CLASS } from '../core/volctrl.js';
import { openDeviceMenu, showInputMenu, menuErrorRow,
  menuOfflineRow, INPUT_ICONS } from '../core/devicemenus.js';
import { roomGridTemplate, registerRoomGrid } from '../core/rooms.js';

// The room's API routes (nodeapi/livingrm.js), one per device below /api/livingrm/
const ROOM_API_NAME = 'livingrm';
const STEREO_ROUTE = `${ROOM_API_NAME}/stereo`;
const LAMP_ROUTE = `${ROOM_API_NAME}/lamp`;
const DESKTOP_ROUTE = `${ROOM_API_NAME}/desktop`;
// the ceiling light has no controller yet: its route answers every command as invalid
const CEILING_ROUTE = `${ROOM_API_NAME}/ceiling`;
const THERMOSTAT_ROUTE = `${ROOM_API_NAME}/thermostat`;

// The room's config. key names the room on the page; apiName its routes (its status at
// /api/livingrm/status, its scenes below /api/livingrm/scenes/). The amp counts its
// volume 0-100. climate, set, makes the room a source in the temperature window's Source
// menu: the thermostat's status, its temperature and humidity at places 3 and 4.
export const LIVING_ROOM_CONFIG = {
  key: 'lr',
  apiName: ROOM_API_NAME,
  name: 'Living Room',
  icon: 'fad fa-couch',
  voltarget: STEREO_ROUTE,
  volmax: 100,
  climate: { target: THERMOSTAT_ROUTE, cmd: 'lr-thermo1', fields: [3, 4] },
  template: livingRoomGridTemplate
};

// Amp inputs in menu order; code is the amp's answer while that input is live, icon the
// one drawn before its label.
const HIFI_INPUTS = [
  {
    code: '6',
    cmd: 'autodac',
    label: 'Auto',
    icon: INPUT_ICONS.Auto
  },
  {
    code: '1',
    cmd: 'usb',
    label: 'USB',
    icon: INPUT_ICONS.USB
  },
  {
    code: '3',
    cmd: 'phono',
    label: 'Phono',
    icon: INPUT_ICONS.Phono
  },
  {
    code: '5',
    cmd: 'opt',
    label: 'Optical',
    icon: INPUT_ICONS.Optical
  },
  {
    code: '4',
    cmd: 'coax',
    label: 'Coaxial',
    icon: INPUT_ICONS.Coaxial
  },
  {
    code: '2',
    cmd: 'aux',
    label: 'Aux',
    icon: INPUT_ICONS.Aux
  }
];

// the amp's answer in place of a state while off, and while muted
const HIFI_OFF_CODE = -1;
const HIFI_MUTED_CODE = 0;

// the two amp menus
const HIFI_INPUT_MENU = 'hfinmenu';
const HIFI_MORE_MENU = 'hfmoremenu';

// the -5% and +5% buttons, which step the subwoofers in subwoofer mode
const VOLUME_STEP_DOWN_BUTTON = 'btn-vol-dwnc';
const VOLUME_STEP_UP_BUTTON = 'btn-vol-upc';

// The room's grid, one row per device (rooms.js), in grid order. A row's status names
// the devices of the room's status (nodeapi/livingrm.js, livingRoomStatus()) whose
// status icons its button shows: the Floor button has the lamp's and the accent LED's,
// as the left and right halves of one icon.
const LIVING_ROOM_DEVICES = [
  {
    kind: 'power',
    route: LAMP_ROUTE,
    cmd: 'wl1_dual',
    slider: 'always',
    icon: 'fad fa-lamp-floor',
    label: 'Floor',
    status: ['floor-lamp', 'floor-accent']
  },
  {
    kind: 'power',
    route: DESKTOP_ROUTE,
    cmd: 'wkststate',
    icon: 'fad fa-desktop-alt',
    label: 'Desktop',
    status: 'desktop'
  },
  {
    kind: 'power',
    route: CEILING_ROUTE,
    cmd: 'clr1',
    icon: 'fad fa-light-ceiling',
    label: 'Ceiling'
  },
  { kind: 'sep' },
  { kind: 'volume' },
  { kind: 'sep' },
  {
    kind: 'button',
    template: {
      buttonId: VOLUME_STEP_DOWN_BUTTON,
      icon: 'fad fa-volume-down',
      label: '-5%'
    },
    press: () => sendVolume(LIVING_ROOM_CONFIG, 'dwnc')
  },
  {
    kind: 'power',
    route: STEREO_ROUTE,
    cmd: 'hifistate',
    icon: 'fad fa-speakers',
    label: 'Stereo',
    status: 'stereo'
  },
  {
    kind: 'button',
    template: {
      buttonId: VOLUME_STEP_UP_BUTTON,
      icon: 'fad fa-volume-up',
      label: '+5%'
    },
    press: () => sendVolume(LIVING_ROOM_CONFIG, 'upc')
  },
  { kind: 'sep' },
  {
    kind: 'button',
    template: {
      buttonId: 'btn-vol-display',
      icon: 'fad fa-volume-off fa-lg',
      label: 'Volume'
    },
    press: () => sendVolume(LIVING_ROOM_CONFIG, 'display')
  },
  {
    kind: 'dropdown',
    template: {
      buttonId: 'btn-show-hifi-amp',
      buttonClass: 'btm-padding',
      icon: 'fad fa-sliders-v',
      label: 'Inputs',
      ...spinnerIds(HIFI_INPUT_MENU),
      menuId: HIFI_INPUT_MENU
    },
    press: () => showHiFiAmpInput()
  },
  {
    kind: 'dropdown',
    template: {
      buttonId: 'btn-show-hifi-more',
      buttonClass: 'btm-padding',
      icon: 'fad fa-list-music',
      label: 'More...',
      ...spinnerIds(HIFI_MORE_MENU),
      menuId: HIFI_MORE_MENU
    },
    press: () => showHiFiMoreMenu()
  }
];

// the room's button grid
function livingRoomGridTemplate() {
  return roomGridTemplate(LIVING_ROOM_CONFIG, LIVING_ROOM_DEVICES);
}
registerRoomGrid(LIVING_ROOM_CONFIG, LIVING_ROOM_DEVICES);
// the step buttons go red with the volume buttons in subwoofer mode
registerVolumeButtons(LIVING_ROOM_CONFIG.key, [
  VOLUME_STEP_DOWN_BUTTON,
  VOLUME_STEP_UP_BUTTON
]);

// Inputs: the amp's inputs, green on the live one
function showHiFiAmpInput() {
  showInputMenu({
    menu: HIFI_INPUT_MENU,
    target: STEREO_ROUTE,
    cmd: 'curinput',
    offCode: HIFI_OFF_CODE,
    inputs: HIFI_INPUTS
  });
}

// The More... menu's Subs Gain row: red while the volume buttons control the
// subwoofers, and a pick flips that.
function subsGainRow() {
  const subwooferMode = subwooferVolumeEnabled(App.currentRoom);
  const row = {
    kind: 'item',
    label: 'Subs Gain',
    onPick: () => subwooferVolumeMode(App.currentRoom, !subwooferMode)
  };
  if (subwooferMode === true) {
    row.rowClass = SUBWOOFER_CLASS;
  }
  return row;
}

// One of the More... menu's switch rows, green while its setting is on, a pick sending
// the stereo the command that flips it: hifiSettingRow('Low Cut', 'togglehpf', true)
function hifiSettingRow(label, command, isOn) {
  return {
    kind: 'item',
    label: label,
    indicator: indicator(isOn),
    send: {
      route: STEREO_ROUTE,
      command: command
    }
  };
}

// More...: Subs Gain (the volume buttons control the subwoofers), and the low cut and
// volume limiter, each green while on
function showHiFiMoreMenu() {
  openDeviceMenu({
    menu: HIFI_MORE_MENU,
    target: STEREO_ROUTE,
    cmd: 'curhpfvollim',
    build: (reply) => {
      // no reply at all is an error too
      if (typeof reply !== 'string') {
        return [menuErrorRow()];
      }
      // one number while off or muted, volLimitState~hpfState while playing
      const replyIsNumber = isNumeric(reply) === true;
      const replyIsStatePair = reply.includes('~');
      if (!replyIsNumber && !replyIsStatePair) {
        return [menuErrorRow()];
      }
      const replyCode = Number(reply);
      if (replyCode === HIFI_OFF_CODE) {
        return [menuOfflineRow()];
      }
      if (replyCode === HIFI_MUTED_CODE) {
        const mutedRow = {
          kind: 'item',
          label: 'Muted'
        };
        return [mutedRow];
      }
      const [limiterState, lowCutState] = reply.split("~");
      return [
        subsGainRow(),
        hifiSettingRow('Low Cut', 'togglehpf', lowCutState == '1'),
        hifiSettingRow('vLimiter', 'vlimit', limiterState == '1')
      ];
    }
  });
}
