// Automate - bathroom: button grid, the Accent and Ambient buttons' menus, and the Settings
// window for the lights' motion sensor and their day and night mode.

import { cleanString, isNumeric, replyFields, indicator, sleep } from '../core/utils.js';
import { picoReplyError, picoRequestQueue, parsePicoNumber, readPicoLog,
  PICO_REFUSED } from '../core/api.js';
import { registerListeners, gridButtonTemplate, closeButtonTemplate, promptWindow,
  onButtons, setSpinner, windowTitleTemplate, setWindowTitle, SETTINGS_WINDOW_CLASS,
  spinnerIds } from '../core/buttons.js';
import { addThumbIcon, swatchesTemplate, markSwatches } from '../core/widgets.js';
import ToggleSwitch from '../core/switch.js';
import { removeDropdowns } from '../core/dropdowns.js';
import { openDeviceMenu, inputMenuRows } from '../core/devicemenus.js';
import { roomGridTemplate, registerRoomGrid } from '../core/rooms.js';

// The room's config. key names the room on the page; apiName its routes (its status at
// /api/bathrm/status, its scenes below /api/bathrm/scenes/). No amp, so no volume target.
// climate null: no sensor, so the room is not in the temperature window's Source menu.
export const BATHROOM_CONFIG = {
  key: 'bthr',
  apiName: 'bathrm',
  name: 'Bathroom',
  icon: 'fad fa-bath',
  climate: null,
  template: bathroomGridTemplate
};

// the two menus
const BTHR_ACCENT_MENU = 'bthraccentmenu';
const BTHR_MAIN_MENU = 'bthrmainmenu';

// The room's grid, one row per device (rooms.js), in grid order: the BathroomLight
// Pico's two lights (Accent, and Ambient for the main light) and its Settings window.
// A row's status names the device of the room's status (nodeapi/bathrm.js,
// bathroomStatus()) whose status icon its button shows.
const BATHROOM_DEVICES = [
  {
    kind: 'dropdown',
    status: 'accent',
    template: {
      buttonId: 'btn-bthr-accent',
      icon: 'fad fa-lightbulb-on',
      label: 'Accent',
      ...spinnerIds(BTHR_ACCENT_MENU),
      menuId: BTHR_ACCENT_MENU
    },
    press: () => showAccentMenu()
  },
  {
    kind: 'dropdown',
    status: 'ambient',
    template: {
      buttonId: 'btn-bthr-main',
      icon: 'fad fa-light-ceiling',
      label: 'Ambient',
      ...spinnerIds(BTHR_MAIN_MENU),
      menuId: BTHR_MAIN_MENU
    },
    press: () => showMainMenu()
  },
  {
    kind: 'button',
    template: {
      buttonId: 'btn-bthr-settings',
      icon: 'fad fa-cog',
      label: 'Settings'
    },
    press: () => bathroomSettingsPrompt()
  }
];

// the room's button grid
function bathroomGridTemplate() {
  return roomGridTemplate(BATHROOM_CONFIG, BATHROOM_DEVICES);
}
registerRoomGrid(BATHROOM_CONFIG, BATHROOM_DEVICES);

//// bathroom ////

// Every command reaches the BathroomLight Pico through its route,
// /api/bathrm/light/<command>, a _set command with its value as ?value=<n>.

const BTHR_TARGET = 'bathrm/light';
// the Pico, whose own commands (config, log) carry its name
const BTHR_DEVICE = 'bthr-light1';
// its two lights: the accent (LED0) dims, the main light (LED1) is on or off
const BTHR_ACCENT = `${BTHR_DEVICE}_accent`;
const BTHR_MAIN = `${BTHR_DEVICE}_main`;

// bthrReplyError()'s answer for a light that did not answer
const BTHR_OFFLINE = 'Light offline';
const BTHR_XMIT_PREFIX = 'bthrXmit:';

// '' for a good reply, or a short line saying what went wrong
function bthrReplyError(reply) {
  return picoReplyError(reply, BTHR_XMIT_PREFIX, BTHR_OFFLINE);
}

// the light serves one request at a time
const bthrRequest = picoRequestQueue(BTHR_TARGET);

// what a light's _state answers while it is on
const BTHR_LIGHT_ON = '1';
// the mode that turns a light on and off by motion
const BTHR_MODE_AUTOMATIC = '1';
// the mode that keeps a light off
const BTHR_MODE_KEEP_OFF = '0';

// A light's modes for inputMenuRows(): code is what <light>_mode answers, and the value
// <light>_mode_set is sent with.
// bathroomModes(BTHR_MAIN)[0] -> { code: '2', cmd: 'bthr-light1_main_mode_set', value: '2', label: 'Stay On' }
function bathroomModes(light) {
  const modeSetCommand = `${light}_mode_set`;
  return [
    {
      code: '2',
      cmd: modeSetCommand,
      value: '2',
      label: 'Stay On'
    },
    {
      code: '1',
      cmd: modeSetCommand,
      value: '1',
      label: 'Automatic'
    },
    {
      code: '0',
      cmd: modeSetCommand,
      value: '0',
      label: 'Keep Off'
    }
  ];
}

// The row a bathroom menu shows for an unusable answer: black when offline, else red.
function bathroomErrorRow(reply) {
  let label = bthrReplyError(reply);
  if (label === '') {
    label = 'Error';
  }
  let indicatorType = 'redind';
  if (label === BTHR_OFFLINE) {
    indicatorType = indicator(false);
  }
  return {
    kind: 'item',
    label: label,
    indicator: indicatorType
  };
}

// A light's mode rows, the mode in force marked: green, but yellow for Keep Off and while
// Automatic holds the light off (nobody within its distance).
// bathroomModeRows(BTHR_MAIN, '1', '0') -> Automatic yellow;
// bathroomModeRows(BTHR_MAIN, '1', '1') -> Automatic green; bathroomModeRows(BTHR_MAIN, '0', '0')
// -> Keep Off yellow.
function bathroomModeRows(light, mode, state) {
  const automaticAndOff = mode === BTHR_MODE_AUTOMATIC && state !== BTHR_LIGHT_ON;
  const keepOff = mode === BTHR_MODE_KEEP_OFF;
  let selectedIndicator = indicator(true);
  if (automaticAndOff || keepOff) {
    selectedIndicator = 'ylwind';
  }
  return inputMenuRows(BTHR_TARGET, mode, bathroomModes(light), selectedIndicator);
}

// Accent: the brightness slider over the mode rows. One request reads all three, as
// level~mode~state; the level is 1-255 on or off, the level the light is at or will come
// on at, and the state 1 while it is on.
function showAccentMenu() {
  openDeviceMenu({
    menu: BTHR_ACCENT_MENU,
    target: BTHR_TARGET,
    cmd: `${BTHR_ACCENT}_menu`,
    build: (reply) => {
      const [level, mode, state] = replyFields(reply);
      if (isNumeric(level) !== true || isNumeric(mode) !== true || isNumeric(state) !== true) {
        return [bathroomErrorRow(reply)];
      }
      const sliderRow = {
        kind: 'slider',
        level: level,
        send: {
          route: BTHR_TARGET,
          command: `${BTHR_ACCENT}_set`
        }
      };
      const modeRows = bathroomModeRows(BTHR_ACCENT, mode, state);
      return [sliderRow, ...modeRows];
    }
  });
}

// Ambient: the main light's mode rows only, as it does not dim. One request reads its mode
// and state, as mode~state.
function showMainMenu() {
  openDeviceMenu({
    menu: BTHR_MAIN_MENU,
    target: BTHR_TARGET,
    cmd: `${BTHR_MAIN}_menu`,
    build: (reply) => {
      const [mode, state] = replyFields(reply);
      if (isNumeric(mode) !== true || isNumeric(state) !== true) {
        return [bathroomErrorRow(reply)];
      }
      return bathroomModeRows(BTHR_MAIN, mode, state);
    }
  });
}

/////// Bathroom Settings Window ///////

// The window reads the light's settings with two commands, and source names the one a
// setting comes from. 'config' is bthr-light1_config, which answers
// accent range~accent mode~main range~main mode~accent fade~off delay, as
// "150~1~30~1~3~30"; 'daynight' is bthr-light1_daynight_config, which answers
// mode~night start~night end~accent night range~main night range~night in effect, as
// "1~2200~700~100~20~0". field is each setting's place in its answer, key its name in the
// _set command (bthr-light1_<key>_set, with the value as ?value=<n>). The off delay, one
// for both lights, is in seconds, ranges (how near someone must come to turn the light on)
// in cm, the fade time is 1-5
// (BTHR_FADE_TIMES), and the night's start and end are clock values, hours x 100 + minutes
// (2230 is 22:30). kind is how it is drawn: a slider for a range, a delay or a clock value,
// a row of dots for the fade. group is the box the setting is drawn in, label its name
// there, and name how a change or error names it in the title.
// period ('day' or 'night') puts the sun or the moon on the slider's thumb. A light's two
// ranges are its day and night distances: the night one is nightOnly, shown only while
// both distances are in use (bthrShowDayNight()), and the day one then goes by its
// pairedLabel.
const BTHR_CONFIG_FIELDS = 6;
const BTHR_DAYNIGHT_FIELDS = 6;
// day and night mode's place in bthr-light1_daynight_config's answer, 1 on and 0 off
const BTHR_DAYNIGHT_MODE_FIELD = 0;
const BTHR_MODE_ON = 1;
const BTHR_MODE_OFF = 0;
// the box of the settings both lights share, drawn over the lights' boxes
const BTHR_DAYNIGHT_GROUP = 'daynight';
// the box of the off delay, which both lights share too, between that box and the lights'
const BTHR_DELAY_GROUP = 'delay';
const BTHR_GROUPS = [
  {
    id: 'main',
    title: 'Ambient Light'
  },
  {
    id: 'accent',
    title: 'Accent Lights'
  }
];
const BTHR_SETTINGS = [
  {
    key: 'night_end',
    group: BTHR_DAYNIGHT_GROUP,
    source: 'daynight',
    field: 2,
    kind: 'clock',
    period: 'day',
    label: 'Daytime begins at',
    name: 'Night end'
  },
  {
    key: 'night_start',
    group: BTHR_DAYNIGHT_GROUP,
    source: 'daynight',
    field: 1,
    kind: 'clock',
    period: 'night',
    label: 'Nighttime begins at',
    name: 'Night start'
  },
  {
    key: 'delay',
    group: BTHR_DELAY_GROUP,
    source: 'config',
    field: 5,
    kind: 'delay',
    label: 'Lights turn off after',
    name: 'Off delay',
    min: 1,
    max: 3600
  },
  {
    key: 'main_range',
    group: 'main',
    source: 'config',
    field: 2,
    kind: 'range',
    period: 'day',
    label: 'Turns on within',
    pairedLabel: 'During the day turn on within',
    name: 'Ambient distance',
    min: 10,
    max: 457
  },
  {
    key: 'main_night_range',
    group: 'main',
    source: 'daynight',
    field: 4,
    kind: 'range',
    period: 'night',
    nightOnly: true,
    label: 'At night turn on within',
    name: 'Ambient night distance',
    min: 10,
    max: 457
  },
  {
    key: 'accent_range',
    group: 'accent',
    source: 'config',
    field: 0,
    kind: 'range',
    period: 'day',
    label: 'Turns on within',
    pairedLabel: 'During the day turn on within',
    name: 'Accent distance',
    min: 10,
    max: 457
  },
  {
    key: 'accent_night_range',
    group: 'accent',
    source: 'daynight',
    field: 3,
    kind: 'range',
    period: 'night',
    nightOnly: true,
    label: 'At night turn on within',
    name: 'Accent night distance',
    min: 10,
    max: 457
  },
  {
    key: 'accent_fade',
    group: 'accent',
    source: 'config',
    field: 4,
    kind: 'fade',
    label: 'Fade time',
    name: 'Accent fade time'
  }
];

// the icon of each period of the day, before a setting's label and on its slider's thumb
const BTHR_PERIOD_ICONS = {
  day: 'fad fa-sun',
  night: 'fad fa-moon'
};

// The accent's fade times, one dot each, shortest first: code is what the light takes and
// answers, label its name beside the dots and in the title, and the comment how long a
// fade from off to full takes (the firmware's LED0_FADE_STEP_MS). Picking one, even the one
// set, makes the light fade to the opposite state and back.
const BTHR_FADE_TIMES = [
  {
    code: 1,
    label: 'Short'  // about 1 s
  },
  {
    code: 2,
    label: 'Medium'  // about 2 s
  },
  {
    code: 3,
    label: 'Long'  // about 3 s
  },
  {
    code: 4,
    label: 'Very Long'  // about 5 s
  },
  {
    code: 5,
    label: 'Extra Long'  // about 15 s
  }
];

// A range or delay slider runs 0-BTHR_SLIDER_STEPS and maps to its setting on an exponential curve,
// value = min * (max / min) ^ (position / steps), so each step changes the value by the same
// share of it: short delays and near distances move a second or an inch at a time, long ones
// in larger steps. Halfway is 60 s on the off delay (1 s - 1 h) and 22 in on the distance
// (4 in - 15 ft). A value set outside min-max shows as it is, with the slider at the nearer end.
const BTHR_SLIDER_STEPS = 1000;

// A clock slider (the night's start and end) runs over the day in steps of
// BTHR_CLOCK_STEP_MINUTES, 0 midnight and BTHR_CLOCK_SLIDER_STEPS 23:45. A time set between
// two steps shows as it is, with the slider at the nearer step.
const BTHR_MINUTES_PER_HOUR = 60;
const BTHR_MINUTES_PER_DAY = 1440;
const BTHR_CLOCK_STEP_MINUTES = 15;
const BTHR_CLOCK_SLIDER_STEPS = 95;

// The light's clock, as the window last read it (bthr-light1_time): set, never set (the
// light answers 0~0~0), or not read (the request failed, or its answer was no time).
const BTHR_CLOCK_SET = 'set';
const BTHR_CLOCK_UNSET = 'unset';
const BTHR_CLOCK_UNREAD = 'unread';
const BTHR_TIME_FIELDS = 3;
// what bthr-light1_time's first field answers once the clock is set
const BTHR_TIME_IS_SET = 1;
// After Set Clock the light asks the server for the time on its own, so the window reads
// the clock again every BTHR_SYNC_READ_MS, BTHR_SYNC_READS times at most, until it is set.
const BTHR_SYNC_READS = 5;
const BTHR_SYNC_READ_MS = 1500;
// how often the "Daytime mode" line is worked out again from the clock last read
const BTHR_NOW_REFRESH_MS = 10000;
// what the clock error says, per clock state, and while Set Clock is under way
const BTHR_CLOCK_ERRORS = {
  [BTHR_CLOCK_UNSET]: {
    headline: 'Clock not set',
    detail: 'The lights use their day distances until it is.'
  },
  [BTHR_CLOCK_UNREAD]: {
    headline: 'Clock not read',
    detail: 'The lights use their day distances if it is not set.'
  }
};
const BTHR_CLOCK_SYNCING = {
  headline: 'Setting the clock...',
  detail: 'Asking the server for the time.'
};

// the window's title over the settings, with the room's icon
const BTHR_TITLE_SETTINGS = 'Bathroom';
const BTHR_TITLE_ICON = 'fad fa-bath';
// The log box's read-outs: what reads each, its name in the window's title and its icon,
// also its button's, and whether it opens at its end.
const BTHR_LOG_VIEW = {
  command: `${BTHR_DEVICE}_log`,
  title: 'Light Log',
  icon: 'fad fa-envelope-open-text',
  scrollToEnd: true
};
const BTHR_SENSOR_VIEW = {
  command: `${BTHR_DEVICE}_sensor`,
  title: 'Sensor Status',
  icon: 'fad fa-sensor-on',
  scrollToEnd: false
};
const BTHR_DISABLED_CLASS = 'is-disabled';
// how long a change or error stands in place of the title
const BTHR_MESSAGE_MS = 3000;
const BTHR_TITLE_ERROR_CLASS = 'bthr__title--error';
// on the title while a message stands in its place
const BTHR_TITLE_MESSAGE_CLASS = 'bthr__title--message';
const BTHR_WIDE_CLASS = 'bthr__prompt--wide';
const BTHR_PROMPT_ID = 'bthr__prompt';
// on the settings panel while each light shows its day and its night distance
const BTHR_PAIRED_CLASS = 'bthr--paired';
// on the settings panel while the night distances are the ones in effect
const BTHR_NIGHT_NOW_CLASS = 'bthr--night-now';
// on what shows only while the two distances do
const BTHR_PAIRED_ONLY_CLASS = 'bthr__paired-only';
// on a light's box while it is unfolded, and the chevron of each state
const BTHR_OPEN_CLASS = 'is-open';
const BTHR_FOLDED_ICON = 'fas fa-chevron-right';
const BTHR_OPEN_ICON = 'fas fa-chevron-down';
// the day and night switch's size
const BTHR_SWITCH_WIDTH = '104px';
const BTHR_SWITCH_HEIGHT = '44px';
// the window's six icon buttons
const BTHR_BUTTON_CLASS = 'button_left_txtwin';

// Opens the Settings window and fills it from the light: the Day / Night Mode box and the Off
// delay box, for both lights, over one folding box per light, both folded.
function bathroomSettingsPrompt() {
  if (document.getElementById(BTHR_PROMPT_ID)) {
    return;
  }
  removeDropdowns();
  let settingsMarkup = '';
  BTHR_GROUPS.forEach(group => {
    settingsMarkup += bthrGroupHTML(group);
  });
  const promptElement = promptWindow(BTHR_PROMPT_ID, `
    ${windowTitleTemplate({
      titleId: 'bthr__title',
      icon: BTHR_TITLE_ICON,
      text: BTHR_TITLE_SETTINGS
    })}
    <div id="bthr__settings">
      ${bthrDayNightHTML()}
      ${bthrDelayHTML()}
      ${settingsMarkup}
      <div class="popup-actions settings-actions">
        ${closeButtonTemplate({
          buttonId: 'bthr__btn-close',
          onClose: () => closeBathroomSettings(),
          buttonClass: BTHR_BUTTON_CLASS
        })}
        ${gridButtonTemplate({
          buttonId: 'bthr__btn-log',
          icon: BTHR_LOG_VIEW.icon,
          buttonClass: BTHR_BUTTON_CLASS
        })}
        ${gridButtonTemplate({
          buttonId: 'bthr__btn-sensor',
          icon: BTHR_SENSOR_VIEW.icon,
          buttonClass: BTHR_BUTTON_CLASS
        })}
      </div>
    </div>
    <div class="popup-ctn bthr__log" id="bthr__log">
      <textarea readonly class="scroll-bar-style console-logbox" id="bthr__logbox" spellcheck="false"></textarea>
      <div class="popup-actions settings-actions">
        ${closeButtonTemplate({
          buttonId: 'bthr__btn-logclose',
          onClose: () => closeBathroomSettings(),
          buttonClass: BTHR_BUTTON_CLASS
        })}
        ${gridButtonTemplate({
          buttonId: 'bthr__btn-back',
          icon: 'fad fa-arrow-left',
          buttonClass: BTHR_BUTTON_CLASS
        })}
        ${gridButtonTemplate({
          buttonId: 'bthr__btn-refresh',
          icon: 'fad fa-sync-alt',
          buttonClass: BTHR_BUTTON_CLASS
        })}
      </div>
    </div>
  `, SETTINGS_WINDOW_CLASS);
  const settingsWindow = {
    win: promptElement,
    title: document.getElementById('bthr__title'),
    panel: 'settings',     // which of the two is showing
    messageTimer: null,
    settingsPanel: document.getElementById('bthr__settings'),
    logPanel: document.getElementById('bthr__log'),
    logBox: document.getElementById('bthr__logbox'),
    controls: {},     // per setting key: its box, slider, label and value label
    values: {},       // per setting key: what the light last confirmed
    // per setting key, bumped on each save, so an older reply cannot pull a slider back
    saveSeq: {},
    // bumped per log read, so Back or a second read drops one in the air
    logSeq: 0,
    // the read-out on show, which Refresh reads again
    logView: null,
    // set on close; a late reply is dropped
    closed: false,
    // true once the settings are read; until then they are greyed out
    ready: false,
    // day and night mode as the light last gave it, its clock (lightClock: { epoch,
    // utcOffset, readAt }, or null), whether each light shows both distances, and
    // whether Set Clock is under way
    dayNight: {
      mode: false,
      clock: BTHR_CLOCK_UNREAD,
      lightClock: null,
      paired: false,
      syncing: false
    },
    // bumped on each press of the switch, so an older reply cannot put it back
    modeSeq: 0,
    modeSwitch: null,
    nowTimer: null
  };
  App.bathroomSettings = settingsWindow;
  BTHR_SETTINGS.forEach(setting => bthrBindSetting(settingsWindow, setting));
  settingsWindow.modeSwitch = new ToggleSwitch(document.getElementById('bthr__mode'), {
    id: 'bthr__mode-switch',
    checked: false,
    width: BTHR_SWITCH_WIDTH,
    height: BTHR_SWITCH_HEIGHT,
    onToggle: () => bthrModeToggled(settingsWindow)
  });
  settingsWindow.modeSwitch.activate();
  settingsWindow.nowTimer = setInterval(() => bthrShowNow(settingsWindow), BTHR_NOW_REFRESH_MS);
  onButtons(promptElement, (button) => {
    switch (button.id) {
      case 'bthr__btn-log':
        bthrShowLog(settingsWindow, BTHR_LOG_VIEW);
        break;
      case 'bthr__btn-sensor':
        bthrShowLog(settingsWindow, BTHR_SENSOR_VIEW);
        break;
      case 'bthr__btn-refresh':
        bthrRefreshLog(settingsWindow);
        break;
      case 'bthr__btn-back':
        settingsWindow.logSeq += 1; // a read in the air is no longer wanted
        bthrShowPanel(settingsWindow, 'settings');
        break;
      case 'bthr__btn-sync':
        bthrSyncClock(settingsWindow);
        break;
    }
  });
  bthrShowPanel(settingsWindow, 'settings');
  bthrShowDayNight(settingsWindow);
  bthrLoadConfig(settingsWindow);
}

// Takes the window down; a reply still in the air is dropped.
export function closeBathroomSettings() {
  const settingsWindow = App.bathroomSettings;
  if (!settingsWindow) {
    return;
  }
  App.bathroomSettings = null;
  settingsWindow.closed = true;
  clearTimeout(settingsWindow.messageTimer);
  settingsWindow.messageTimer = null;
  settingsWindow.logSeq += 1;
  clearInterval(settingsWindow.nowTimer);
  settingsWindow.nowTimer = null;
  settingsWindow.modeSwitch.destroy();
  settingsWindow.win.remove();
}

// the id of one setting's box, which its slider and value ids extend
function bthrSettingId(setting) {
  return `bthr__set-${setting.key}`;
}

// the markup of every setting of one group, in BTHR_SETTINGS order
function bthrGroupItemsHTML(groupId) {
  let itemsMarkup = '';
  BTHR_SETTINGS.forEach(setting => {
    if (setting.group === groupId) {
      itemsMarkup += bthrSettingHTML(setting);
    }
  });
  return itemsMarkup;
}

// The Day / Night Mode box, for both lights: the mode's switch (a ToggleSwitch, put in
// #bthr__mode once the window is drawn), then, by bthrShowDayNight(), either the night's
// start and end over the "Daytime mode" line, or the clock error with its Set Clock button, or
// neither while the mode is off.
function bthrDayNightHTML() {
  return `
    <div class="settings-box" id="bthr__daynight">
      <div class="bthr__switch-row">
        <span class="bthr__group-title">Day / Night Mode</span>
        <span class="bthr__switch" id="bthr__mode"></span>
      </div>
      <div class="bthr__times" id="bthr__times">
        ${bthrGroupItemsHTML(BTHR_DAYNIGHT_GROUP)}
        <div class="bthr__now">
          <span id="bthr__now-text"></span>
          <span class="bthr__now-clock" id="bthr__now-clock"></span>
        </div>
      </div>
      <div class="bthr__clock-error" id="bthr__clock-error">
        <div class="bthr__clock-error-head">
          <i class="fad fa-exclamation-triangle"></i><span id="bthr__clock-error-headline"></span>
        </div>
        <div class="bthr__clock-error-detail" id="bthr__clock-error-detail"></div>
        ${gridButtonTemplate({
          buttonId: 'bthr__btn-sync',
          icon: 'fad fa-clock',
          label: 'Set Clock',
          buttonClass: 'bthr__sync',
          textId: 'bthr__sync-text',
          spinnerId: 'bthr__sync-spinner'
        })}
      </div>
    </div>`;
}

// The Off delay box, for both lights: its title over the delay's slider. Always shown, and
// it does not fold.
function bthrDelayHTML() {
  return `
    <div class="settings-box" id="bthr__delay">
      <div class="bthr__group-title">Off delay</div>
      ${bthrGroupItemsHTML(BTHR_DELAY_GROUP)}
    </div>`;
}

// One light's folding box: its title and chevron, which a press folds and unfolds
// (bthrFoldListeners()), over a one-line summary of its settings while folded
// (bthrShowSummary()) and the settings themselves while open. Drawn folded. A press
// anywhere on a folded box unfolds it, as the title then covers the box (bathrm.css).
function bthrGroupHTML(group) {
  return `
    <div class="settings-box bthr__light" id="bthr__group-${group.id}">
      <div class="bthr__fold-head" id="bthr__head-${group.id}">
        <span class="bthr__group-title">${group.title}</span>
        <i class="${BTHR_FOLDED_ICON} bthr__chevron" id="bthr__chevron-${group.id}"></i>
      </div>
      <div class="bthr__summary" id="bthr__summary-${group.id}">--</div>
      <div class="bthr__fold-body">
        ${bthrGroupItemsHTML(group.id)}
      </div>
    </div>`;
}
registerListeners(bthrFoldListeners());

// one listener per light's title, which folds or unfolds its box
function bthrFoldListeners() {
  const listeners = {};
  BTHR_GROUPS.forEach(group => {
    listeners[`bthr__head-${group.id}`] = () => bthrToggleGroup(group);
  });
  return listeners;
}

// Unfolds a folded light's box and folds an open one, each on its own; the chevron points
// down while it is open.
function bthrToggleGroup(group) {
  const box = document.getElementById(`bthr__group-${group.id}`);
  const chevron = document.getElementById(`bthr__chevron-${group.id}`);
  if (!box || !chevron) {
    return;
  }
  const open = box.classList.toggle(BTHR_OPEN_CLASS);
  let chevronIcon = BTHR_FOLDED_ICON;
  if (open === true) {
    chevronIcon = BTHR_OPEN_ICON;
  }
  chevron.className = `${chevronIcon} bthr__chevron`;
}

// the sun or the moon before a summary's value: bthrPeriodIconHTML('night')
function bthrPeriodIconHTML(period) {
  return `<i class="${BTHR_PERIOD_ICONS[period]} bthr__period bthr__period--${period}"></i>`;
}

// One setting in its group's box: a label and value over a slider, or over the fade dots.
// A setting with a period has its icon on the slider's thumb.
function bthrSettingHTML(setting) {
  if (setting.kind === 'fade') {
    return bthrFadeHTML(setting);
  }
  const settingId = bthrSettingId(setting);
  let itemClass = 'bthr__item';
  if (setting.nightOnly === true) {
    itemClass = `${itemClass} ${BTHR_PAIRED_ONLY_CLASS}`;
  }
  let sliderClass = 'slider-wide_container bthr__slider';
  if (setting.period) {
    sliderClass = `${sliderClass} bthr__slider--${setting.period}`;
  }
  let sliderSteps = BTHR_SLIDER_STEPS;
  if (setting.kind === 'clock') {
    sliderSteps = BTHR_CLOCK_SLIDER_STEPS;
  }
  return `
    <div class="${itemClass}" id="${settingId}">
      <div class="settings-box__head">
        <span class="bthr__label" id="${settingId}-label">${setting.label}</span>
        <span class="bthr__value" id="${settingId}-value">--</span>
      </div>
      <div class="${sliderClass}">
        <input type="range" class="slider-wide" id="${settingId}-slider"
          min="0" max="${sliderSteps}" step="1" value="0">
      </div>
    </div>`;
}

// the id of one fade time's dot: bthrFadeDotId(setting, 3) -> 'bthr__set-accent_fade-dot-3'
function bthrFadeDotId(setting, code) {
  return `${bthrSettingId(setting)}-dot-${code}`;
}

// The fade time in its group's box: a label and value over one dot per fade time, in the
// colour prompt's swatch style.
function bthrFadeHTML(setting) {
  const settingId = bthrSettingId(setting);
  const dotsMarkup = swatchesTemplate(BTHR_FADE_TIMES.map(fadeTime => ({
    id: bthrFadeDotId(setting, fadeTime.code),
    title: fadeTime.label
  })));
  return `
    <div class="bthr__item" id="${settingId}">
      <div class="settings-box__head">
        <span class="bthr__label">${setting.label}</span>
        <span class="bthr__value" id="${settingId}-value">--</span>
      </div>
      <div class="bthr__dots">${dotsMarkup}
      </div>
    </div>`;
}
registerListeners(bthrFadeDotListeners());

// one listener per fade dot
function bthrFadeDotListeners() {
  const listeners = {};
  BTHR_SETTINGS.forEach(setting => {
    if (setting.kind !== 'fade') {
      return;
    }
    BTHR_FADE_TIMES.forEach(fadeTime => {
      listeners[bthrFadeDotId(setting, fadeTime.code)] = () => {
        bthrFadePicked(App.bathroomSettings, setting, fadeTime.code);
      };
    });
  });
  return listeners;
}

// A fade dot: marks it at once and sends it, which also shows the fade on the light; a
// refusal puts the mark back (bthrSaveSetting).
function bthrFadePicked(settingsWindow, setting, code) {
  if (!settingsWindow) {
    return;
  }
  bthrShowValue(settingsWindow, setting, code);
  bthrSaveSetting(settingsWindow, setting, code);
}

// finds a setting's elements and wires its slider, with its period's icon on the thumb;
// the fade dots are wired by bthrFadeDotListeners()
function bthrBindSetting(settingsWindow, setting) {
  const settingId = bthrSettingId(setting);
  const settingControls = {
    box: document.getElementById(settingId),
    slider: document.getElementById(`${settingId}-slider`),
    label: document.getElementById(`${settingId}-label`),
    value: document.getElementById(`${settingId}-value`)
  };
  settingsWindow.controls[setting.key] = settingControls;
  if (setting.kind === 'fade') {
    return;
  }
  if (setting.period) {
    const periodIcon = BTHR_PERIOD_ICONS[setting.period];
    addThumbIcon(settingControls.slider.parentNode, settingControls.slider, {
      low: periodIcon,
      high: periodIcon
    });
  }
  // the label follows the drag; the light hears only the release
  settingControls.slider.addEventListener('input', () => {
    bthrSliderMoved(settingsWindow, setting);
  });
  settingControls.slider.addEventListener('change', () => {
    bthrSliderReleased(settingsWindow, setting);
  });
}

// Swaps between the settings ('settings') and the log box ('log'), the window's title
// naming the one shown: the room over the settings, the read-out over the log box.
function bthrShowPanel(settingsWindow, name) {
  let settingsDisplay = 'none';
  let logDisplay = 'flex';
  if (name === 'settings') {
    settingsDisplay = 'block';
    logDisplay = 'none';
  }
  // the log and sensor status keep the height the settings had (the window's, read
  // before they swap), so the window only grows wider
  if (name === 'settings') {
    settingsWindow.win.style.height = '';
  } else if (settingsWindow.panel === 'settings') {
    const settingsHeight = settingsWindow.win.offsetHeight;
    settingsWindow.win.style.height = `${settingsHeight}px`;
  }
  settingsWindow.settingsPanel.style.display = settingsDisplay;
  settingsWindow.logPanel.style.display = logDisplay;
  // the log and sensor status run wide
  settingsWindow.win.classList.toggle(BTHR_WIDE_CLASS, name !== 'settings');
  settingsWindow.panel = name;
  // a message showing belonged to the panel being left
  bthrRestoreTitle(settingsWindow);
}

// Reads one of the light's read-outs (BTHR_LOG_VIEW, BTHR_SENSOR_VIEW) into the log box,
// under its name and icon. The log opens on its newest line, the sensor status at the top.
function bthrShowLog(settingsWindow, logView) {
  settingsWindow.logView = logView;
  bthrShowPanel(settingsWindow, 'log');
  settingsWindow.logBox.value = 'Loading...';
  settingsWindow.logBox.scrollTop = 0;
  readPicoLog(settingsWindow, bthrRequest, bthrReplyError, logView.command, logView.scrollToEnd);
}

// reads the read-out on show again
function bthrRefreshLog(settingsWindow) {
  bthrShowLog(settingsWindow, settingsWindow.logView);
}

// puts the title back for the panel shown, dropping any message in its place
function bthrRestoreTitle(settingsWindow) {
  clearTimeout(settingsWindow.messageTimer);
  settingsWindow.messageTimer = null;
  if (settingsWindow.panel === 'settings') {
    setWindowTitle(settingsWindow.title, BTHR_TITLE_SETTINGS, BTHR_TITLE_ICON);
  } else {
    setWindowTitle(settingsWindow.title, settingsWindow.logView.title, settingsWindow.logView.icon);
  }
  settingsWindow.title.classList.remove(BTHR_TITLE_ERROR_CLASS);
  settingsWindow.title.classList.remove(BTHR_TITLE_MESSAGE_CLASS);
}

// Shows a message in place of the settings title: 'Off delay: 6 min 8 s', an error in
// red. It gives way after BTHR_MESSAGE_MS, or held, to the next message. A closed window,
// or the log box showing, leaves it unshown.
function bthrShowMessage(settingsWindow, text, isError = false, held = false) {
  if (settingsWindow.closed === true) {
    return;
  }
  if (settingsWindow.panel !== 'settings') {
    return;
  }
  clearTimeout(settingsWindow.messageTimer);
  settingsWindow.messageTimer = null;
  setWindowTitle(settingsWindow.title, text);
  settingsWindow.title.classList.add(BTHR_TITLE_MESSAGE_CLASS);
  settingsWindow.title.classList.toggle(BTHR_TITLE_ERROR_CLASS, isError === true);
  if (held === true) {
    return;
  }
  settingsWindow.messageTimer = setTimeout(() => bthrRestoreTitle(settingsWindow), BTHR_MESSAGE_MS);
}

// greys the settings and the day and night switch out until a read from the light lands;
// the greyed box also takes no presses, which is all that stops the fade dots
function bthrSetReady(settingsWindow, ready) {
  settingsWindow.ready = ready === true;
  bthrLockModeSwitch(settingsWindow);
  BTHR_SETTINGS.forEach(setting => {
    const settingControls = settingsWindow.controls[setting.key];
    settingControls.box.classList.toggle(BTHR_DISABLED_CLASS, ready !== true);
    if (settingControls.slider) {
      settingControls.slider.disabled = ready !== true;
    }
  });
}

// One of the light's settings reads as its fields:
// bthrReadFields('150~1~30~1~3~30', 6) -> { fields: ['150', '30', ...], error: '' }, or
// { fields: [], error } with what went wrong: the light's own error, or an answer that is
// not fieldCount whole numbers.
function bthrReadFields(reply, fieldCount) {
  const replyError = bthrReplyError(reply);
  if (replyError !== '') {
    return { fields: [], error: replyError };
  }
  const fields = cleanString(String(reply)).split('~');
  const complete = fields.length === fieldCount;
  if (!complete || !fields.every(field => isNumeric(field))) {
    return { fields: [], error: 'Could not read settings' };
  }
  return { fields: fields, error: '' };
}

// Fills every setting from the light: bthr-light1_config, bthr-light1_daynight_config and
// its clock (bthr-light1_time), one after another through the light's one queue.
async function bthrLoadConfig(settingsWindow) {
  bthrSetReady(settingsWindow, false);
  bthrShowMessage(settingsWindow, 'Reading settings...', false, true);
  const configReply = await bthrRequest(`${BTHR_DEVICE}_config`);
  if (settingsWindow.closed === true) {
    return;
  }
  const configRead = bthrReadFields(configReply, BTHR_CONFIG_FIELDS);
  let error = configRead.error;
  let dayNightRead = { fields: [], error: '' };
  if (error === '') {
    const dayNightReply = await bthrRequest(`${BTHR_DEVICE}_daynight_config`);
    if (settingsWindow.closed === true) {
      return;
    }
    dayNightRead = bthrReadFields(dayNightReply, BTHR_DAYNIGHT_FIELDS);
    error = dayNightRead.error;
  }
  if (error !== '') {
    // held: the settings stay greyed out, and this says why
    bthrShowMessage(settingsWindow, error, true, true);
    return;
  }
  // a clock that cannot be read is no failed load: the Day / Night Mode box says so
  await bthrReadClock(settingsWindow);
  if (settingsWindow.closed === true) {
    return;
  }
  const fieldsBySource = {
    config: configRead.fields,
    daynight: dayNightRead.fields
  };
  BTHR_SETTINGS.forEach(setting => {
    const value = Number(fieldsBySource[setting.source][setting.field]);
    settingsWindow.values[setting.key] = value;
    bthrShowValue(settingsWindow, setting, value);
  });
  const modeValue = Number(dayNightRead.fields[BTHR_DAYNIGHT_MODE_FIELD]);
  settingsWindow.dayNight.mode = modeValue === BTHR_MODE_ON;
  bthrSetReady(settingsWindow, true);
  bthrShowDayNight(settingsWindow);
  if (settingsWindow.panel === 'settings') {
    bthrRestoreTitle(settingsWindow);
  }
}

//// day and night mode ////

// Reads the light's clock (bthr-light1_time, "set~epoch~UTC offset", as
// "1~1798570991~-18000") into settingsWindow.dayNight: set, with the time and when it was
// read; never set ("0~0~0"); or not read. Answers true when it is set.
async function bthrReadClock(settingsWindow) {
  const reply = await bthrRequest(`${BTHR_DEVICE}_time`);
  if (settingsWindow.closed === true) {
    return false;
  }
  const dayNight = settingsWindow.dayNight;
  dayNight.lightClock = null;
  const timeRead = bthrReadFields(reply, BTHR_TIME_FIELDS);
  if (timeRead.error !== '') {
    dayNight.clock = BTHR_CLOCK_UNREAD;
    return false;
  }
  const clockIsSet = Number(timeRead.fields[0]) === BTHR_TIME_IS_SET;
  if (!clockIsSet) {
    dayNight.clock = BTHR_CLOCK_UNSET;
    return false;
  }
  dayNight.clock = BTHR_CLOCK_SET;
  dayNight.lightClock = {
    epoch: Number(timeRead.fields[1]),
    utcOffset: Number(timeRead.fields[2]),
    readAt: Date.now()
  };
  return true;
}

// The minute of the day on the light now, 0-1439, from its clock as last read and the
// time passed since: 22:30 -> 1350.
function bthrLightMinute(lightClock) {
  const msPerSecond = 1000;
  const secondsPerMinute = 60;
  const secondsPerDay = BTHR_MINUTES_PER_DAY * secondsPerMinute;
  const elapsedMs = Date.now() - lightClock.readAt;
  const elapsedSeconds = Math.floor(elapsedMs / msPerSecond);
  const localSeconds = lightClock.epoch + lightClock.utcOffset + elapsedSeconds;
  const secondsIntoDay = ((localSeconds % secondsPerDay) + secondsPerDay) % secondsPerDay;
  return Math.floor(secondsIntoDay / secondsPerMinute);
}

// True when a minute of the day is at night, by the light's own rule (daynight.cpp): from
// the night's start up to, not including, its end; an end before the start runs past
// midnight, and a start equal to the end is never night.
// bthrMinuteIsAtNight(1410, 1320, 420) -> true (23:30 in a 22:00-07:00 night)
function bthrMinuteIsAtNight(minuteOfDay, nightStartMinute, nightEndMinute) {
  const atOrAfterStart = minuteOfDay >= nightStartMinute;
  const beforeEnd = minuteOfDay < nightEndMinute;
  if (nightStartMinute < nightEndMinute) {
    return atOrAfterStart && beforeEnd;
  }
  if (nightStartMinute > nightEndMinute) {
    return atOrAfterStart || beforeEnd;
  }
  return false;
}

// The "Nighttime mode ... 1:20 AM" line under the night's start and end, and which of each
// light's two distances is the one in effect (BTHR_NIGHT_NOW_CLASS greys the other's
// icon in the light's summary), worked out from the light's clock as last read and the night as the sliders
// last confirmed it. Run again every BTHR_NOW_REFRESH_MS and after each change.
function bthrShowNow(settingsWindow) {
  if (settingsWindow.closed === true) {
    return;
  }
  const dayNight = settingsWindow.dayNight;
  if (dayNight.paired !== true || dayNight.lightClock === null) {
    settingsWindow.settingsPanel.classList.remove(BTHR_NIGHT_NOW_CLASS);
    return;
  }
  const minuteNow = bthrLightMinute(dayNight.lightClock);
  const nightStartMinute = bthrClockMinutes(settingsWindow.values.night_start);
  const nightEndMinute = bthrClockMinutes(settingsWindow.values.night_end);
  const nightNow = bthrMinuteIsAtNight(minuteNow, nightStartMinute, nightEndMinute);
  let periodText = 'Daytime mode';
  if (nightNow === true) {
    periodText = 'Nighttime mode';
  }
  settingsWindow.settingsPanel.classList.toggle(BTHR_NIGHT_NOW_CLASS, nightNow === true);
  document.getElementById('bthr__now-text').textContent = periodText;
  const clockNow = bthrClockFromMinutes(minuteNow);
  document.getElementById('bthr__now-clock').textContent = bthrFormatClock(clockNow);
}

// locks the day and night switch until the settings are read and while Set Clock runs
function bthrLockModeSwitch(settingsWindow) {
  if (settingsWindow.modeSwitch === null) {
    return;
  }
  const locked = settingsWindow.ready !== true || settingsWindow.dayNight.syncing === true;
  settingsWindow.modeSwitch.wrapper.classList.toggle(BTHR_DISABLED_CLASS, locked);
}

// Draws the window for day and night mode as it stands (settingsWindow.dayNight). With the
// mode on and the light's clock set, each light shows both distances (BTHR_PAIRED_CLASS),
// each named for its time of day, and the Day / Night Mode box shows the night's start and
// end. With the mode on and no clock the lights go by their day distance alone, as the
// light itself does, and the box shows the clock error with Set Clock. With the mode off
// the box shows only its switch.
function bthrShowDayNight(settingsWindow) {
  if (settingsWindow.closed === true) {
    return;
  }
  const dayNight = settingsWindow.dayNight;
  const clockIsSet = dayNight.clock === BTHR_CLOCK_SET;
  const paired = dayNight.mode === true && clockIsSet;
  const showsClockError = dayNight.mode === true && !clockIsSet;
  dayNight.paired = paired;
  settingsWindow.settingsPanel.classList.toggle(BTHR_PAIRED_CLASS, paired);
  settingsWindow.modeSwitch.checkbox.checked = dayNight.mode === true;
  bthrLockModeSwitch(settingsWindow);
  let timesDisplay = 'none';
  if (paired) {
    timesDisplay = 'block';
  }
  document.getElementById('bthr__times').style.display = timesDisplay;
  let errorDisplay = 'none';
  if (showsClockError) {
    errorDisplay = 'block';
  }
  document.getElementById('bthr__clock-error').style.display = errorDisplay;
  if (showsClockError) {
    let errorText = BTHR_CLOCK_ERRORS[dayNight.clock];
    if (dayNight.syncing === true) {
      errorText = BTHR_CLOCK_SYNCING;
    }
    document.getElementById('bthr__clock-error-headline').textContent = errorText.headline;
    document.getElementById('bthr__clock-error-detail').textContent = errorText.detail;
  }
  setSpinner('bthr__sync-text', 'bthr__sync-spinner', dayNight.syncing === true);
  const syncButton = document.getElementById('bthr__btn-sync');
  syncButton.classList.toggle(BTHR_DISABLED_CLASS, dayNight.syncing === true);
  BTHR_SETTINGS.forEach(setting => {
    if (!setting.pairedLabel) {
      return;
    }
    let labelText = setting.label;
    if (paired) {
      labelText = setting.pairedLabel;
    }
    settingsWindow.controls[setting.key].label.textContent = labelText;
  });
  bthrShowNow(settingsWindow);
  bthrShowSummaries(settingsWindow);
}

// the switch was flipped: sends the mode it now stands at
function bthrModeToggled(settingsWindow) {
  const wanted = settingsWindow.modeSwitch.checkbox.checked === true;
  bthrSaveMode(settingsWindow, wanted);
}

// Sends day and night mode (bthr-light1_daynight_set, 1 on, 0 off) and draws the window
// for what the light took. A refusal puts the switch back and re-reads every setting.
async function bthrSaveMode(settingsWindow, wanted) {
  settingsWindow.modeSeq += 1;
  const sequence = settingsWindow.modeSeq;
  let modeValue = BTHR_MODE_OFF;
  if (wanted === true) {
    modeValue = BTHR_MODE_ON;
  }
  const reply = await bthrRequest(`${BTHR_DEVICE}_daynight_set`, modeValue);
  if (settingsWindow.closed === true) {
    return;
  }
  const { answer, error } = parsePicoNumber(reply, bthrReplyError);
  const newest = sequence === settingsWindow.modeSeq;
  if (error !== '') {
    if (newest) {
      bthrShowDayNight(settingsWindow);
    }
    if (error === PICO_REFUSED) {
      await bthrLoadConfig(settingsWindow);
    }
    // after the re-read, so the reason is what stays on screen
    bthrShowMessage(settingsWindow, `Day and night: ${error}`, true);
    return;
  }
  settingsWindow.dayNight.mode = Number(answer) === BTHR_MODE_ON;
  if (!newest) {
    return;
  }
  bthrShowDayNight(settingsWindow);
  let modeText = 'Off';
  if (settingsWindow.dayNight.mode === true) {
    modeText = 'On';
  }
  bthrShowMessage(settingsWindow, `Day and night: ${modeText}`);
}

// Set Clock: has the light ask the server for the time (bthr-light1_time_sync, which
// answers 1 started, or 0 when a sync is already running), then reads its clock until it
// is set or BTHR_SYNC_READS reads have found it unset. The switch and the button are
// locked meanwhile, the button showing its spinner. A clock still not set brings the
// error back and says so in the title.
async function bthrSyncClock(settingsWindow) {
  const dayNight = settingsWindow.dayNight;
  if (dayNight.syncing === true) {
    return;
  }
  dayNight.syncing = true;
  bthrShowDayNight(settingsWindow);
  const reply = await bthrRequest(`${BTHR_DEVICE}_time_sync`);
  if (settingsWindow.closed === true) {
    return;
  }
  let failure = parsePicoNumber(reply, bthrReplyError).error;
  let clockIsSet = false;
  let readsLeft = BTHR_SYNC_READS;
  while (failure === '' && clockIsSet !== true && readsLeft > 0) {
    readsLeft -= 1;
    await sleep(BTHR_SYNC_READ_MS);
    if (settingsWindow.closed === true) {
      return;
    }
    clockIsSet = await bthrReadClock(settingsWindow);
    if (settingsWindow.closed === true) {
      return;
    }
  }
  if (failure === '' && clockIsSet !== true) {
    failure = 'still not set';
  }
  dayNight.syncing = false;
  bthrShowDayNight(settingsWindow);
  if (failure !== '') {
    bthrShowMessage(settingsWindow, `Clock: ${failure}`, true);
    return;
  }
  bthrShowMessage(settingsWindow, 'Clock set');
}

//// a light's summary ////

// One setting's part of its light's summary, or '' for one the summary leaves out:
// a distance as "12 in" (with its sun or moon while both distances show, the night one
// only then), the fade time as "Long fade".
function bthrSummaryPart(settingsWindow, setting, value) {
  const valueText = bthrFormatValue(setting, value);
  if (setting.kind === 'fade') {
    return `${valueText} fade`;
  }
  const paired = settingsWindow.dayNight.paired === true;
  if (!paired) {
    if (setting.nightOnly === true) {
      return '';
    }
    return valueText;
  }
  return `${bthrPeriodIconHTML(setting.period)}${valueText}`;
}

// A folded light's line under its title, from the values the light last confirmed:
// "4.9 ft · Long fade", or with both distances "☀ 4.9 ft · ☾ 3.3 ft · Long fade".
function bthrShowSummary(settingsWindow, group) {
  const summaryParts = [];
  BTHR_SETTINGS.forEach(setting => {
    if (setting.group !== group.id) {
      return;
    }
    const value = settingsWindow.values[setting.key];
    if (value === undefined) {
      return;
    }
    const summaryPart = bthrSummaryPart(settingsWindow, setting, value);
    if (summaryPart !== '') {
      summaryParts.push(summaryPart);
    }
  });
  let summaryMarkup = '--';
  if (summaryParts.length > 0) {
    summaryMarkup = summaryParts.join(' · ');
  }
  document.getElementById(`bthr__summary-${group.id}`).innerHTML = summaryMarkup;
}

// every light's summary
function bthrShowSummaries(settingsWindow) {
  BTHR_GROUPS.forEach(group => bthrShowSummary(settingsWindow, group));
}

// what a value reads as beside its slider or dots
function bthrFormatValue(setting, value) {
  if (setting.kind === 'delay') {
    return bthrFormatDelay(value);
  }
  if (setting.kind === 'fade') {
    return bthrFormatFade(value);
  }
  if (setting.kind === 'clock') {
    return bthrFormatClock(value);
  }
  return bthrFormatDistance(value);
}

// 3 -> "Long", 5 -> "Extra Long"; a fade time the dots do not offer reads as its number
function bthrFormatFade(code) {
  const fadeTime = BTHR_FADE_TIMES.find(time => time.code === code);
  if (!fadeTime) {
    return String(code);
  }
  return fadeTime.label;
}

// Distances are cm on the light and the sliders; only the read-out is in feet, or in
// inches under 3 ft, where the main light's short reach sits.
const BTHR_CM_PER_INCH = 2.54;
const BTHR_INCHES_PER_FOOT = 12;
const BTHR_INCHES_SHOWN_BELOW_FEET = 3;

// 30 -> "12 in", 150 -> "4.9 ft"
function bthrFormatDistance(centimetres) {
  const inches = centimetres / BTHR_CM_PER_INCH;
  const feet = inches / BTHR_INCHES_PER_FOOT;
  if (feet < BTHR_INCHES_SHOWN_BELOW_FEET) {
    const wholeInches = Math.round(inches);
    return `${wholeInches} in`;
  }
  return `${feet.toFixed(1)} ft`;
}

// 45 -> "45 s", 330 -> "5 min 30 s", 7260 -> "2 h 1 min"
function bthrFormatDelay(seconds) {
  const secondsPerMinute = 60;
  const minutesPerHour = 60;
  if (seconds < secondsPerMinute) {
    return `${seconds} s`;
  }
  const totalMinutes = Math.floor(seconds / secondsPerMinute);
  const leftSeconds = seconds % secondsPerMinute;
  if (totalMinutes < minutesPerHour) {
    if (leftSeconds === 0) {
      return `${totalMinutes} min`;
    }
    return `${totalMinutes} min ${leftSeconds} s`;
  }
  const hours = Math.floor(totalMinutes / minutesPerHour);
  const leftMinutes = totalMinutes % minutesPerHour;
  if (leftMinutes === 0) {
    return `${hours} h`;
  }
  return `${hours} h ${leftMinutes} min`;
}

// a clock value's minute of the day: bthrClockMinutes(2230) -> 1350
function bthrClockMinutes(clockValue) {
  const clockHourFactor = 100;
  const hours = Math.floor(clockValue / clockHourFactor);
  const minutes = clockValue % clockHourFactor;
  return hours * BTHR_MINUTES_PER_HOUR + minutes;
}

// a minute of the day's clock value: bthrClockFromMinutes(1350) -> 2230
function bthrClockFromMinutes(minuteOfDay) {
  const clockHourFactor = 100;
  const hours = Math.floor(minuteOfDay / BTHR_MINUTES_PER_HOUR);
  const minutes = minuteOfDay % BTHR_MINUTES_PER_HOUR;
  return hours * clockHourFactor + minutes;
}

// A clock value as the 12 hour time it is: 2230 -> "10:30 PM", 700 -> "7:00 AM",
// 0 -> "12:00 AM"
function bthrFormatClock(clockValue) {
  const clockHourFactor = 100;
  const hoursPerHalfDay = 12;
  const hours = Math.floor(clockValue / clockHourFactor);
  const minutes = clockValue % clockHourFactor;
  let suffix = 'AM';
  if (hours >= hoursPerHalfDay) {
    suffix = 'PM';
  }
  let shownHours = hours % hoursPerHalfDay;
  if (shownHours === 0) {
    shownHours = hoursPerHalfDay;
  }
  const shownMinutes = String(minutes).padStart(2, '0');
  return `${shownHours}:${shownMinutes} ${suffix}`;
}

// clock slider position -> clock value: bthrClockFromSlider(90) -> 2230
function bthrClockFromSlider(position) {
  const minuteOfDay = position * BTHR_CLOCK_STEP_MINUTES;
  return bthrClockFromMinutes(minuteOfDay);
}

// clock value -> clock slider position, the nearest step: bthrSliderFromClock(2230) -> 90
function bthrSliderFromClock(clockValue) {
  const minuteOfDay = bthrClockMinutes(clockValue);
  const nearestStep = Math.round(minuteOfDay / BTHR_CLOCK_STEP_MINUTES);
  // 23:53 and later round up to midnight, which the slider's last step stands in for
  if (nearestStep > BTHR_CLOCK_SLIDER_STEPS) {
    return BTHR_CLOCK_SLIDER_STEPS;
  }
  return nearestStep;
}

// slider position -> the setting's value: bthrValueFromSlider(offDelay, 500) -> 60 (s)
function bthrValueFromSlider(setting, position) {
  if (setting.kind === 'clock') {
    return bthrClockFromSlider(position);
  }
  const sliderFraction = position / BTHR_SLIDER_STEPS;
  const rangeRatio = setting.max / setting.min;
  const growth = Math.pow(rangeRatio, sliderFraction);
  const value = setting.min * growth;
  return Math.round(value);
}

// the setting's value -> slider position: bthrSliderFromValue(offDelay, 60) -> 500
function bthrSliderFromValue(setting, value) {
  if (setting.kind === 'clock') {
    return bthrSliderFromClock(value);
  }
  // a value outside the slider's range stands at the nearer end
  let boundedValue = value;
  if (boundedValue < setting.min) {
    boundedValue = setting.min;
  }
  if (boundedValue > setting.max) {
    boundedValue = setting.max;
  }
  const rangeRatio = setting.max / setting.min;
  const valueRatio = boundedValue / setting.min;
  const sliderFraction = Math.log(valueRatio) / Math.log(rangeRatio);
  const sliderPosition = sliderFraction * BTHR_SLIDER_STEPS;
  return Math.round(sliderPosition);
}

// the value the slider stands at now, as the light counts it
function bthrSliderValue(settingsWindow, setting) {
  const position = Number(settingsWindow.controls[setting.key].slider.value);
  return bthrValueFromSlider(setting, position);
}

// puts a value on its slider, or marks its fade dot, and shows it beside them
function bthrShowValue(settingsWindow, setting, value) {
  const settingControls = settingsWindow.controls[setting.key];
  if (setting.kind === 'fade') {
    bthrMarkFadeDot(setting, value);
  } else {
    settingControls.slider.value = bthrSliderFromValue(setting, value);
  }
  settingControls.value.textContent = bthrFormatValue(setting, value);
}

// Draws the fade time set's dot larger in the theme colour; one the dots do not offer
// leaves them all grey.
function bthrMarkFadeDot(setting, code) {
  markSwatches(BTHR_FADE_TIMES.map(fadeTime => [
    bthrFadeDotId(setting, fadeTime.code),
    fadeTime.code === code
  ]));
}

// while dragged: only the value beside the slider follows
function bthrSliderMoved(settingsWindow, setting) {
  const value = bthrSliderValue(settingsWindow, setting);
  settingsWindow.controls[setting.key].value.textContent = bthrFormatValue(setting, value);
}

// on release: sends the value, unless the slider is back where it was
function bthrSliderReleased(settingsWindow, setting) {
  const value = bthrSliderValue(settingsWindow, setting);
  if (value === settingsWindow.values[setting.key]) {
    bthrShowValue(settingsWindow, setting, value);
    return;
  }
  bthrSaveSetting(settingsWindow, setting, value);
}

// Sends one setting and shows what the light took. A refusal puts the control back and
// re-reads every setting.
async function bthrSaveSetting(settingsWindow, setting, value) {
  let sequence = 1;
  if (settingsWindow.saveSeq[setting.key]) {
    sequence = settingsWindow.saveSeq[setting.key] + 1;
  }
  settingsWindow.saveSeq[setting.key] = sequence;
  const reply = await bthrRequest(`${BTHR_DEVICE}_${setting.key}_set`, value);
  if (settingsWindow.closed === true) {
    return;
  }
  const { answer, error } = parsePicoNumber(reply, bthrReplyError);
  const newest = sequence === settingsWindow.saveSeq[setting.key];
  if (error !== '') {
    if (newest) {
      bthrShowValue(settingsWindow, setting, settingsWindow.values[setting.key]);
    }
    if (error === PICO_REFUSED) {
      await bthrLoadConfig(settingsWindow);
    }
    // after the re-read, so the reason is what stays on screen
    bthrShowMessage(settingsWindow, `${setting.name}: ${error}`, true);
    return;
  }
  const confirmed = Number(answer);
  settingsWindow.values[setting.key] = confirmed;
  // a new night start or end may change which distances are in effect
  bthrShowNow(settingsWindow);
  bthrShowSummaries(settingsWindow);
  if (newest) {
    bthrShowValue(settingsWindow, setting, confirmed);
    bthrShowMessage(settingsWindow, `${setting.name}: ${bthrFormatValue(setting, confirmed)}`);
  }
}
