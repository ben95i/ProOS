// Automate - temperature and thermostat window: two thermometers for the source room (picked
// from the Source menu under them and kept in the browser, apart from the room on screen;
// its config's climate names the reading), the SmartThermo's setpoint display, mode and
// blower boxes, and the settings view (text colour, brightness, status and log). The
// status and climate are read again HVAC_POLL_MS after each read lands while the window
// is open, paused by the page's activity timer (pauseHvacRefresh(),
// resumeHvacRefresh(), called from main.js).
// openHvacWindow() and closeHvacWindow(); state is on App.hvacWindow while open.

import { cleanString, isNumeric, makeElement, setDisplayById } from '../core/utils.js';
import { sendCmd, requestThrottle, picoReplyError, picoRequestQueue, parsePicoNumber,
  readPicoLog, PICO_REFUSED, PICO_NO_REPLY } from '../core/api.js';
import { registerListeners, gridButtonTemplate, closeButtonTemplate,
  dropdownButtonTemplate, promptWindow, showSpinner, SNAPPED_WINDOW_CLASS,
  windowTitleTemplate, spinnerIds } from '../core/buttons.js';
import { swatchesTemplate, markSwatches, addThumbIcon, followSliderLevels,
  SLIDER_ICONS } from '../core/widgets.js';
import { openDropdown, removeDropdowns,
  beginMenuRequest, menuRequestCurrent } from '../core/dropdowns.js';
import { reportNotConnected, reportException } from '../core/error.js';

//// thermostat API ////

// Commands reach the Pico through its route, /api/livingrm/thermostat/<command>
// (lr-thermo1<command>, a _set command with its value as ?value=<n>), on one queue.

const HVAC_TARGET = 'livingrm/thermostat';
const HVAC_DEVICE = 'lr-thermo1';
const HVAC_XMIT_PREFIX = 'lrXmit:';
const HVAC_OFFLINE = 'Offline';
const hvacRequest = picoRequestQueue(HVAC_TARGET);

// '' for a good reply, or a short line saying what went wrong
function hvacReplyError(reply) {
  return picoReplyError(reply, HVAC_XMIT_PREFIX, HVAC_OFFLINE);
}

// lr-thermo1 answers mode~fan~setpoint~temperature~humidity~sensor~W1~Y1~G~running;
// the places of the fields the window reads
const STATUS_FIELD_COUNT = 10;
const STATUS_FIELDS = {
  mode: 0,
  fan: 1,
  setpoint: 2,
  sensor: 5,
  fanRelay: 8,
  running: 9
};

// the running field while the furnace or AC runs, and a relay field while closed
const RUNNING_HEAT = '1';
const RUNNING_COOL = '2';
const RELAY_CLOSED = '1';

// the sensor states that are a fault: 2 startup lockout, 3 stale, 4 failed
const SENSOR_FAULTS = ['2', '3', '4'];

// The setpoint range in whole °F. A press shows at once and is sent at most this often.
const SETPOINT_MIN = 50;
const SETPOINT_MAX = 80;
const SETPOINT_STEP = 1;
const SETPOINT_SEND_MS = 600;

// the backlight slider's send rate while dragged, the release always sent
const BACKLIGHT_SEND_MS = 250;

// how long after a status read lands the next one is asked for, while the page is active
const HVAC_POLL_MS = 5000;

// The Mode and Fan menus. code is the setting's status field while in force, running the
// running state that lights the mode's icon, and isRunning(fields) whether what the
// setting controls is running.
const HVAC_SETTINGS = {
  mode: {
    command: 'mode',
    what: 'mode',
    field: STATUS_FIELDS.mode,
    isRunning: (fields) => {
      const mode = hvacChoice('mode', fields[STATUS_FIELDS.mode]);
      return mode.running !== null && fields[STATUS_FIELDS.running] === mode.running;
    },
    menuId: 'hvac__mode-menu',
    // the one refusal the thermostat gives a valid mode
    refusedText: 'The HVAC refused it: cool is refused while its sensor has failed.',
    choices: [
      {
        code: '1',
        label: 'Heat',
        icon: 'fad fa-fire-alt',
        running: RUNNING_HEAT
      },
      {
        code: '2',
        label: 'Cool',
        icon: 'fad fa-snowflake',
        running: RUNNING_COOL
      },
      {
        code: '0',
        label: 'Off',
        icon: 'fad fa-toggle-off',
        running: null
      }
    ]
  },
  fan: {
    command: 'fan',
    what: 'fan mode',
    field: STATUS_FIELDS.fan,
    isRunning: (fields) => fields[STATUS_FIELDS.fanRelay] === RELAY_CLOSED,
    menuId: 'hvac__fan-menu',
    refusedText: 'The HVAC refused it.',
    choices: [
      {
        code: '0',
        label: 'Auto'
      },
      {
        code: '1',
        label: 'On'
      }
    ]
  }
};

// The display colours the swatches offer, 8 of the firmware's 15 (DISPLAY_TEXT_COLORS in
// display.h). code is the thermostat's answer while set.
const HVAC_TEXT_COLORS = [
  {
    code: '0',
    label: 'White',
    color: '#ffffff'
  },
  {
    code: '2',
    label: 'Red',
    color: '#ff0000'
  },
  {
    code: '3',
    label: 'Orange',
    color: '#ff7900'
  },
  {
    code: '5',
    label: 'Yellow',
    color: '#ffff00'
  },
  {
    code: '7',
    label: 'Green',
    color: '#00ff00'
  },
  {
    code: '9',
    label: 'Cyan',
    color: '#00ffff'
  },
  {
    code: '11',
    label: 'Blue',
    color: '#296dff'
  },
  {
    code: '13',
    label: 'Magenta',
    color: '#ff00ff'
  }
];
const HVAC_READ_REFUSED = 'The HVAC refused it: its firmware may be older than this command.';

//// thermometers ////

// the range each thermometer's tube covers
const TEMP_MIN = 25;
const TEMP_MAX = 100;
const HUMIDITY_MIN = 5;
const HUMIDITY_MAX = 100;

// a thermometer with no reading
const NO_READING = '--';

// The source room's key, kept in the browser (localStorage) as the room on screen is.
const HVAC_SOURCE_KEY = 'thermo-source';
const HVAC_SOURCE_MENU = 'hvac__source-menu';

//// window ////

const HVAC_PROMPT_ID = 'temp__prompt';
// the Refresh button's label, and the spinner standing in for its icon while the window
// reads
const HVAC_REFRESH = spinnerIds('hvac__refresh');
// the Brightness circle's icon and the spinner standing in for it while the level is read
const HVAC_BRIGHTNESS = spinnerIds('hvac__brightness');
const HVAC_BACKLIGHT_MENU = 'hvac__backlight-menu';
const HVAC_VIEW_MENU = 'hvac__view-menu';
// The log box's read-outs: what reads each, its name (capitals by CSS) and icon, and
// whether it opens at its end.
const HVAC_STATUS_VIEW = {
  command: `${HVAC_DEVICE}_status`,
  title: 'Status',
  icon: 'fad fa-tachometer',
  scrollToEnd: false
};
const HVAC_LOG_VIEW = {
  command: `${HVAC_DEVICE}_log`,
  title: 'Events',
  icon: 'fad fa-envelope-open-text',
  scrollToEnd: true
};
// on whichever of the two panels is not showing
const HVAC_HIDDEN_CLASS = 'hvac__panel--hidden';
// the icon drawn lit while its equipment runs
const HVAC_STATE_ICON_CLASS = 'hvac__state-icon';
const HVAC_FAULT_TEXT = 'Fault';
const HVAC_ERROR_TEXT = 'Error';
// the dot of the menu row in force: green while what it sets runs, yellow while idle
const DOT_GREEN_CLASS = 'ind_dot_green';
const DOT_YELLOW_CLASS = 'ind_dot_yellow';

// the id of a choice's menu row
function hvacChoiceRowId(kind, code) {
  return `hvac__row-${kind}-${code}`;
}

// the id of the dot in a choice's row
function hvacChoiceDotId(kind, code) {
  return `hvac__dot-${kind}-${code}`;
}

// One menu row per choice, with its dot: hvacChoiceRowsTemplate('fan')
function hvacChoiceRowsTemplate(kind) {
  let rows = '';
  HVAC_SETTINGS[kind].choices.forEach(choice => {
    rows += `
      <a id="${hvacChoiceRowId(kind, choice.code)}">${choice.label}<span class="ind_dot" id="${hvacChoiceDotId(kind, choice.code)}"></span></a>`;
  });
  return rows;
}

// The mode's or blower's box: its icon over its name, opening its menu.
// hvacStateButtonTemplate('fan', 'hvac__state-icon fad fa-fan')
function hvacStateButtonTemplate(kind, iconClass) {
  return dropdownButtonTemplate({
    buttonId: `hvac__btn-${kind}`,
    icon: iconClass,
    iconId: `hvac__state-${kind}-icon`,
    label: `<span class="hvac__caption" id="hvac__state-${kind}-text"></span>`,
    buttonClass: 'hvac__state',
    menuId: HVAC_SETTINGS[kind].menuId,
    menuClass: 'dd-button',
    menuContent: hvacChoiceRowsTemplate(kind)
  });
}

// the id of a text colour's swatch
function hvacSwatchId(code) {
  return `hvac__swatch-${code}`;
}

// one swatch per text colour, in the colour prompt's style
function hvacSwatchesTemplate() {
  return swatchesTemplate(HVAC_TEXT_COLORS.map(textColor => ({
    id: hvacSwatchId(textColor.code),
    title: textColor.label,
    color: textColor.color
  })));
}

// The Display panel: the colours, then the Brightness circle and its slider.
function hvacDisplayPanelTemplate() {
  return `
    <fieldset class="btn-group hvac__display">
      <div class="btn-group-label"><i class="fad fa-tv"></i><span>Display</span></div>
      <div class="hvac__swatches">${hvacSwatchesTemplate()}
        ${dropdownButtonTemplate({
          buttonId: 'hvac__btn-brightness',
          icon: 'fad fa-sun',
          ...HVAC_BRIGHTNESS,
          iconSpinner: true,
          buttonClass: 'hvac__brightness',
          menuId: HVAC_BACKLIGHT_MENU,
          menuContent: `
            <a class="slider-wide_container no-hover">
              <input type="range" class="slider-wide" id="hvac__backlight-slider"
                min="0" max="255" step="1" value="0">
            </a>`
        })}
      </div>
    </fieldset>`;
}

// The log box's title, also a button: its menu's one row is the other read-out.
function hvacViewTitleTemplate() {
  return dropdownButtonTemplate({
    buttonId: 'hvac__btn-view',
    icon: HVAC_STATUS_VIEW.icon,
    iconId: 'hvac__view-icon',
    label: '<span id="hvac__log-title"></span>',
    buttonClass: 'hvac__view',
    menuId: HVAC_VIEW_MENU,
    menuClass: 'dd-button',
    menuContent: `
      <a id="hvac__row-view"><i id="hvac__row-view-icon"></i><span id="hvac__row-view-text"></span></a>`
  });
}

// the id of a source room's menu row
function hvacSourceRowId(roomKey) {
  return `hvac__source-row-${roomKey}`;
}

// The Source line under the thermometers, also a button: its menu has one row per room
// with a climate, its name and icon, the source's own row hidden.
// hvacSourceTemplate([LIVING_ROOM_CONFIG, BEDROOM_CONFIG])
function hvacSourceTemplate(climateRooms) {
  let rows = '';
  climateRooms.forEach(roomConfig => {
    rows += `
      <a id="${hvacSourceRowId(roomConfig.key)}">${roomConfig.name}<i class="${roomConfig.icon}"></i></a>`;
  });
  return dropdownButtonTemplate({
    buttonId: 'hvac__btn-source',
    label: '<span id="hvac__source"></span>',
    buttonClass: 'hvac__source',
    menuId: HVAC_SOURCE_MENU,
    menuClass: 'dd-button',
    menuContent: rows
  });
}

// one listener per source room's menu row
function hvacSourceListeners(climateRooms) {
  const listeners = {};
  climateRooms.forEach(roomConfig => {
    listeners[hvacSourceRowId(roomConfig.key)] = () => hvacPickSource(App.hvacWindow, roomConfig);
  });
  return listeners;
}

// The window: thermometers and thermostat over three buttons, and the settings view that
// takes their place.
function hvacWindowTemplate(climateRooms) {
  return `
  <div class="hvac__main" id="hvac__main">
    <fieldset class="btn-group hvac__climate">
      <div class="btn-group-label"><span>Humidity/Temperature</span></div>
      <div id="temp_therm_grid">
        <div class="thermometer">
          <div class="temperature" id="hvac__2" data-value="${NO_READING}"></div>
        </div>
        <div class="thermometer">
          <div class="temperature" id="hvac__1" data-value="${NO_READING}"></div>
        </div>
      </div>
      ${hvacSourceTemplate(climateRooms)}
    </fieldset>
    <fieldset class="btn-group hvac__controls">
      <div class="btn-group-label"><span>HVAC</span></div>
      <div class="hvac__lcd" id="hvac__lcd"></div>
      ${hvacStateButtonTemplate('mode', HVAC_STATE_ICON_CLASS)}
      ${hvacStateButtonTemplate('fan', `${HVAC_STATE_ICON_CLASS} fad fa-fan`)}
      ${gridButtonTemplate({
        buttonId: 'hvac__btn-up',
        icon: 'fad fa-chevron-up'
      })}
      ${gridButtonTemplate({
        buttonId: 'hvac__btn-down',
        icon: 'fad fa-chevron-down'
      })}
    </fieldset>
    <div class="hvac__actions">
      ${closeButtonTemplate({
        buttonId: 'temp__btn-close',
        onClose: () => closeHvacWindow()
      })}
      ${gridButtonTemplate({
        buttonId: 'hvac__btn-settings',
        icon: 'fad fa-cog'
      })}
      ${gridButtonTemplate({
        buttonId: 'hvac__btn-refresh',
        icon: 'fad fa-sync-alt',
        ...HVAC_REFRESH,
        iconSpinner: true
      })}      
    </div>
  </div>
  <div class="hvac__logview ${HVAC_HIDDEN_CLASS}" id="hvac__log">
    ${windowTitleTemplate({ icon: 'fad fa-thermometer-half', text: 'HVAC Setup', titleClass: 'hvac__setup-title' })}
    ${hvacDisplayPanelTemplate()}
    <fieldset class="btn-group hvac__log">
      <div class="btn-group-label">${hvacViewTitleTemplate()}</div>
      <div class="popup-ctn">
        <textarea readonly class="scroll-bar-style console-logbox" id="hvac__logbox" spellcheck="false"></textarea>
      </div>
    </fieldset>
    <div class="hvac__actions">
      ${closeButtonTemplate({
        buttonId: 'hvac__btn-logclose',
        onClose: () => closeHvacWindow()
      })}
      ${gridButtonTemplate({
        buttonId: 'hvac__btn-back',
        icon: 'fad fa-arrow-left'
      })}
      ${gridButtonTemplate({
        buttonId: 'hvac__btn-logrefresh',
        icon: 'fad fa-sync-alt'
      })}
    </div>
  </div>`;
}
registerListeners({
  'hvac__btn-up':         () => hvacStepSetpoint(App.hvacWindow, SETPOINT_STEP),
  'hvac__btn-down':       () => hvacStepSetpoint(App.hvacWindow, -SETPOINT_STEP),
  'hvac__btn-mode':       () => hvacOpenChoiceMenu(App.hvacWindow, 'mode'),
  'hvac__btn-fan':        () => hvacOpenChoiceMenu(App.hvacWindow, 'fan'),
  'hvac__btn-refresh':    () => hvacRefresh(App.hvacWindow),
  'hvac__btn-settings':   () => hvacOpenSettings(App.hvacWindow),
  'hvac__btn-brightness': () => hvacOpenBrightnessMenu(App.hvacWindow),
  'hvac__btn-view':       () => openDropdown(HVAC_VIEW_MENU),
  'hvac__btn-source':     () => openDropdown(HVAC_SOURCE_MENU),
  'hvac__row-view':       () => hvacSwitchView(App.hvacWindow),
  'hvac__btn-logrefresh': () => hvacRefreshSettings(App.hvacWindow),
  'hvac__btn-back':       () => hvacBack(App.hvacWindow)
});
registerListeners(hvacChoiceListeners());
registerListeners(hvacSwatchListeners());

// one listener per choice row of the Mode and Fan menus
function hvacChoiceListeners() {
  const listeners = {};
  for (const kind of Object.keys(HVAC_SETTINGS)) {
    HVAC_SETTINGS[kind].choices.forEach(choice => {
      listeners[hvacChoiceRowId(kind, choice.code)] = () => hvacSaveChoice(App.hvacWindow, kind, choice.code);
    });
  }
  return listeners;
}

// one listener per swatch
function hvacSwatchListeners() {
  const listeners = {};
  HVAC_TEXT_COLORS.forEach(textColor => {
    listeners[hvacSwatchId(textColor.code)] = () => hvacSaveColor(App.hvacWindow, textColor);
  });
  return listeners;
}

// The source room kept in the browser, or the first room when none is kept or the kept
// one has no climate any more: hvacSavedSource([LIVING_ROOM_CONFIG, BEDROOM_CONFIG])
function hvacSavedSource(climateRooms) {
  const savedKey = localStorage.getItem(HVAC_SOURCE_KEY);
  const savedRoom = climateRooms.find(roomConfig => roomConfig.key === savedKey);
  if (savedRoom) {
    return savedRoom;
  }
  return climateRooms[0];
}

// Opens the window and reads the thermostat and the source room's climate into it.
// climateRooms: the room configs with a climate, in menu order; the source is one of them.
export function openHvacWindow(climateRooms) {
  if (App.hvacWindow) {
    return;
  }
  removeDropdowns();
  registerListeners(hvacSourceListeners(climateRooms));
  const promptElement = promptWindow(HVAC_PROMPT_ID, hvacWindowTemplate(climateRooms),
    SNAPPED_WINDOW_CLASS);
  const hvacWindow = {
    win: promptElement,
    climateRooms: climateRooms,
    sourceRoom: hvacSavedSource(climateRooms),
    mainPanel: document.getElementById('hvac__main'),
    logPanel: document.getElementById('hvac__log'),
    brightnessText: document.getElementById(HVAC_BRIGHTNESS.textId),
    brightnessSpinner: document.getElementById(HVAC_BRIGHTNESS.spinnerId),
    backlightSlider: document.getElementById('hvac__backlight-slider'),
    logTitle: document.getElementById('hvac__log-title'),
    viewIcon: document.getElementById('hvac__view-icon'),
    viewRowIcon: document.getElementById('hvac__row-view-icon'),
    viewRowText: document.getElementById('hvac__row-view-text'),
    logBox: document.getElementById('hvac__logbox'),
    lcd: document.getElementById('hvac__lcd'),
    source: document.getElementById('hvac__source'),
    temperature: document.getElementById('hvac__1'),
    humidity: document.getElementById('hvac__2'),
    modeIcon: document.getElementById('hvac__state-mode-icon'),
    modeText: document.getElementById('hvac__state-mode-text'),
    fanIcon: document.getElementById('hvac__state-fan-icon'),
    fanText: document.getElementById('hvac__state-fan-text'),
    upButton: document.getElementById('hvac__btn-up'),
    refreshText: document.getElementById(HVAC_REFRESH.textId),
    refreshSpinner: document.getElementById(HVAC_REFRESH.spinnerId),
    downButton: document.getElementById('hvac__btn-down'),
    status: null,           // the fields of the last status read, or null
    setpoint: null,         // on the display: the thermostat's, or a press of ours
    setpointPending: false, // a press the thermostat has not confirmed yet
    sentSetpoint: null,     // the last setpoint sent
    sendSetpoint: null,     // throttled hvacSaveSetpoint()
    sendBacklight: null,    // throttled hvacSaveBacklight()
    readSeq: 0,             // bumped per status read, so only the newest is drawn
    logSeq: 0,              // bumped per log read, so Back or a second read drops one
    colorSeq: 0,            // bumped per colour read or press, so only the newest marks a swatch
    logView: null,          // the read-out in the log box, which Refresh reads again
    pollTimer: null,        // the next status read's timer
    readFailing: false,     // the last read got no answer from the API: the next only logs
    paused: false,          // the page went idle: no reads until it is used again
    closed: false           // set on close; a late reply is dropped
  };
  hvacWindow.sendSetpoint = requestThrottle((value) => {
    hvacSaveSetpoint(hvacWindow, value);
  }, SETPOINT_SEND_MS);
  hvacWindow.sendBacklight = requestThrottle((value) => {
    hvacSaveBacklight(hvacWindow, value);
  }, BACKLIGHT_SEND_MS);
  hvacWireBacklightSlider(hvacWindow);
  App.hvacWindow = hvacWindow;
  hvacShowStatus(hvacWindow, null);
  hvacRefresh(hvacWindow);
}

// Takes the window down; a setpoint press still waiting is sent rather than lost.
export function closeHvacWindow() {
  const hvacWindow = App.hvacWindow;
  if (!hvacWindow) {
    return;
  }
  App.hvacWindow = null;
  hvacWindow.closed = true;
  clearTimeout(hvacWindow.pollTimer);
  hvacWindow.sendSetpoint.cancel();
  hvacWindow.sendBacklight.cancel();
  const unsentPress = hvacWindow.setpointPending === true &&
    hvacWindow.setpoint !== hvacWindow.sentSetpoint;
  if (unsentPress) {
    hvacRequest(`${HVAC_DEVICE}_target_set`, hvacWindow.setpoint);
  }
  hvacWindow.logSeq += 1;
  hvacWindow.win.remove();
}

// Swaps between the panels and the settings view, which stand in one place, closing any
// open menu.
function hvacShowPanel(hvacWindow, name) {
  removeDropdowns();
  const showingLog = name === 'log';
  hvacWindow.mainPanel.classList.toggle(HVAC_HIDDEN_CLASS, showingLog);
  hvacWindow.logPanel.classList.toggle(HVAC_HIDDEN_CLASS, !showingLog);
}

//// reading ////

// Puts the source room's name on the Source line and leaves only the other rooms in its
// menu, as the room selector does.
function hvacShowSource(hvacWindow) {
  const sourceRoom = hvacWindow.sourceRoom;
  hvacWindow.source.textContent = `Source: ${sourceRoom.name}`;
  hvacWindow.climateRooms.forEach(roomConfig => {
    const isSource = roomConfig.key === sourceRoom.key;
    let rowDisplay = '';
    if (isSource) {
      rowDisplay = 'none';
    }
    setDisplayById(hvacSourceRowId(roomConfig.key), rowDisplay);
  });
}

// A Source menu row was picked: keeps the room in the browser and reads it.
function hvacPickSource(hvacWindow, roomConfig) {
  if (!hvacWindow) {
    return;
  }
  removeDropdowns();
  hvacWindow.sourceRoom = roomConfig;
  localStorage.setItem(HVAC_SOURCE_KEY, roomConfig.key);
  // the room before's readings stay while it is read, so each tube moves straight to the
  // new level rather than emptying first
  hvacRefresh(hvacWindow);
}

// Reads the thermostat's status and the source room's climate together and shows each as
// it lands, then books the next read once both have (hvacSchedulePoll()). A read booked
// and not yet begun is replaced by this one.
async function hvacRefresh(hvacWindow) {
  clearTimeout(hvacWindow.pollTimer);
  hvacWindow.pollTimer = null;
  hvacWindow.readSeq += 1;
  const sequence = hvacWindow.readSeq;
  const climate = hvacWindow.sourceRoom.climate;
  hvacShowSource(hvacWindow);
  showSpinner(hvacWindow.refreshText, hvacWindow.refreshSpinner, true);
  // A read the API does not answer is reported once: while the reads keep failing, the
  // ones after the first only log, or the popup would come back with every poll.
  const readOptions = { quiet: hvacWindow.readFailing === true };
  const statusRead = hvacRequest(HVAC_DEVICE, '', readOptions);
  let climateRead = statusRead;
  const climateIsThermostat = climate.target === HVAC_TARGET && climate.cmd === HVAC_DEVICE;
  if (climateIsThermostat === false) {
    climateRead = sendCmd(climate.target, climate.cmd, '', readOptions);
  }
  // The thermostat's own answer is drawn as it lands, not held for the source room's: a
  // bedroom hub slow to answer would hold the setpoint and mode back with it.
  const statusShown = statusRead.then(statusReply => {
    if (hvacReadIsNewest(hvacWindow, sequence)) {
      hvacShowStatus(hvacWindow, statusReply);
    }
    return statusReply;
  });
  const [statusReply, climateReply] = await Promise.all([statusShown, climateRead]);
  hvacWindow.readFailing = statusReply === null || climateReply === null;
  // a newer read stops the Refresh spinner when it lands
  if (!hvacReadIsNewest(hvacWindow, sequence)) {
    return;
  }
  showSpinner(hvacWindow.refreshText, hvacWindow.refreshSpinner, false);
  hvacShowClimate(hvacWindow, climate, climateReply);
  hvacSchedulePoll(hvacWindow);
}

// Is this read still the window's newest, with the window open? A read overtaken by a
// newer one, or landing after the window closed, draws nothing.
function hvacReadIsNewest(hvacWindow, sequence) {
  return hvacWindow.closed !== true && sequence === hvacWindow.readSeq;
}

// Books the next status read, unless the page has gone idle.
function hvacSchedulePoll(hvacWindow) {
  clearTimeout(hvacWindow.pollTimer);
  hvacWindow.pollTimer = null;
  if (hvacWindow.paused === true) {
    return;
  }
  hvacWindow.pollTimer = setTimeout(() => {
    hvacRefresh(hvacWindow);
  }, HVAC_POLL_MS);
}

// The page's activity timer ran out: stops reading until the page is used again. A read
// under way still lands, and books no next one.
export function pauseHvacRefresh() {
  const hvacWindow = App.hvacWindow;
  if (!hvacWindow) {
    return;
  }
  hvacWindow.paused = true;
  clearTimeout(hvacWindow.pollTimer);
  hvacWindow.pollTimer = null;
}

// The page is used again (every click comes here): reads at once if reading was paused.
// The read is booked for the end of the click, so a button that reads (Refresh, Mode,
// Fan) replaces it with its own and the thermostat is asked once, not twice.
export function resumeHvacRefresh() {
  const hvacWindow = App.hvacWindow;
  if (!hvacWindow || hvacWindow.paused === false) {
    return;
  }
  hvacWindow.paused = false;
  clearTimeout(hvacWindow.pollTimer);
  hvacWindow.pollTimer = setTimeout(() => {
    hvacRefresh(hvacWindow);
  }, 0);
}

// a thermometer reading: "71.3" or "72", where the thermostat answers "NA" with none
function isReading(value) {
  return typeof value === 'string' && /^-?\d+(\.\d+)?$/.test(value);
}

// The temperature and humidity out of a climate reply, at climate.fields' places:
// "72~41" with [0, 1] -> { temperature: '72', humidity: '41' }. null when either is missing.
function hvacClimateValues(climate, reply) {
  if (typeof reply !== 'string') {
    return null;
  }
  const fields = cleanString(reply).split('~');
  const [temperatureField, humidityField] = climate.fields;
  const temperature = fields[temperatureField];
  const humidity = fields[humidityField];
  if (!isReading(temperature) || !isReading(humidity)) {
    return null;
  }
  return { temperature: temperature, humidity: humidity };
}

// how much of the tube one reading fills, as a percentage of its range
function thermometerFill(value, minValue, maxValue) {
  let held = Number(value);
  if (held >= maxValue) {
    held = maxValue;
  }
  if (held <= minValue) {
    held = minValue;
  }
  const aboveFloor = held - minValue;
  const fullRange = maxValue - minValue;
  return (aboveFloor / fullRange) * 100;
}

// puts one reading on its thermometer, or empties it for no reading
function thermometerShow(element, value, unit, minValue, maxValue) {
  if (value === null) {
    element.style.height = '0%';
    element.dataset.value = NO_READING;
    return;
  }
  const fillPercent = thermometerFill(value, minValue, maxValue);
  element.style.height = `${fillPercent}%`;
  element.dataset.value = `${value}${unit}`;
}

// fills both thermometers from a climate reply
function hvacShowClimate(hvacWindow, climate, reply) {
  const values = hvacClimateValues(climate, reply);
  let temperature = null;
  let humidity = null;
  if (values !== null) {
    temperature = values.temperature;
    humidity = values.humidity;
  }
  thermometerShow(hvacWindow.temperature, temperature, '°F', TEMP_MIN, TEMP_MAX);
  thermometerShow(hvacWindow.humidity, humidity, '%', HUMIDITY_MIN, HUMIDITY_MAX);
}

// The status reply's fields, or null with what went wrong:
// "1~0~70~69.4~41.0~0~1~0~0~1" -> { fields: ['1', '0', '70', …], error: '' }
function hvacParseStatus(reply) {
  const error = hvacReplyError(reply);
  if (error !== '') {
    return { fields: null, error: error };
  }
  const fields = cleanString(String(reply)).split('~');
  const complete = fields.length === STATUS_FIELD_COUNT;
  if (!complete || !isNumeric(fields[STATUS_FIELDS.setpoint])) {
    return { fields: null, error: HVAC_ERROR_TEXT };
  }
  return { fields: fields, error: '' };
}

// Draws the thermostat panel from a status reply; with none usable the display reads "--"
// and the setpoint buttons are off.
function hvacShowStatus(hvacWindow, reply) {
  let parsed = { fields: null, error: '' };
  if (reply !== null) {
    parsed = hvacParseStatus(reply);
  }
  const fields = parsed.fields;
  hvacWindow.status = fields;
  hvacWindow.upButton.disabled = fields === null;
  hvacWindow.downButton.disabled = fields === null;
  if (fields === null) {
    if (hvacWindow.setpointPending === false) {
      hvacWindow.setpoint = null;
    }
    hvacShowSetpoint(hvacWindow);
    hvacShowIcon(hvacWindow.modeIcon, 'fad fa-thermometer-half', '');
    hvacWindow.modeText.textContent = parsed.error;
    hvacShowIcon(hvacWindow.fanIcon, 'fad fa-fan', '');
    hvacWindow.fanText.textContent = '';
    return;
  }
  if (hvacWindow.setpointPending === false) {
    hvacWindow.setpoint = Number(fields[STATUS_FIELDS.setpoint]);
  }
  hvacShowSetpoint(hvacWindow);
  hvacShowMode(hvacWindow, fields);
  hvacShowFan(hvacWindow, fields);
}

// the mode's icon and name, lit while its equipment runs
function hvacShowMode(hvacWindow, fields) {
  const mode = hvacChoice('mode', fields[STATUS_FIELDS.mode]);
  const running = fields[STATUS_FIELDS.running];
  let state = '';
  if (running === RUNNING_HEAT && mode.running === RUNNING_HEAT) {
    state = 'is-heat';
  } else if (running === RUNNING_COOL && mode.running === RUNNING_COOL) {
    state = 'is-cool';
  }
  let caption = mode.label;
  const sensorFault = SENSOR_FAULTS.includes(fields[STATUS_FIELDS.sensor]);
  if (sensorFault === true) {
    state = 'is-fault';
    caption = HVAC_FAULT_TEXT;
  }
  hvacShowIcon(hvacWindow.modeIcon, mode.icon, state);
  hvacWindow.modeText.textContent = caption;
}

// the blower's icon, turning while its relay is closed, and the fan mode
function hvacShowFan(hvacWindow, fields) {
  const fanMode = hvacChoice('fan', fields[STATUS_FIELDS.fan]);
  let state = '';
  if (fields[STATUS_FIELDS.fanRelay] === RELAY_CLOSED) {
    state = 'is-fan';
  }
  hvacShowIcon(hvacWindow.fanIcon, 'fad fa-fan', state);
  hvacWindow.fanText.textContent = fanMode.label;
}

// a setting's choice for a code, or a stand-in named by the code when it is not known
function hvacChoice(kind, code) {
  const choice = HVAC_SETTINGS[kind].choices.find(known => known.code === code);
  if (choice) {
    return choice;
  }
  return { code: code, label: code, icon: 'fad fa-question', running: null };
}

// sets an icon's glyph and state ('' for unlit); the blower's turns while lit
function hvacShowIcon(iconElement, iconClass, state) {
  iconElement.className = `${HVAC_STATE_ICON_CLASS} ${iconClass}`;
  if (state !== '') {
    iconElement.classList.add(state);
  }
  iconElement.classList.toggle('fa-spin', state === 'is-fan');
}

//// setpoint display ////

// 5 x 7 dot-matrix glyphs, one string per row, '#' lit. The degree sign is three wide.
const LCD_BLANK = ' ';
const LCD_GLYPHS = {
  ' ': ['.....', '.....', '.....', '.....', '.....', '.....', '.....'],
  '0': ['.###.', '#...#', '#..##', '#.#.#', '##..#', '#...#', '.###.'],
  '1': ['..#..', '.##..', '..#..', '..#..', '..#..', '..#..', '.###.'],
  '2': ['.###.', '#...#', '....#', '...#.', '..#..', '.#...', '#####'],
  '3': ['#####', '...#.', '..#..', '...#.', '....#', '#...#', '.###.'],
  '4': ['...#.', '..##.', '.#.#.', '#..#.', '#####', '...#.', '...#.'],
  '5': ['#####', '#....', '####.', '....#', '....#', '#...#', '.###.'],
  '6': ['..##.', '.#...', '#....', '####.', '#...#', '#...#', '.###.'],
  '7': ['#####', '....#', '...#.', '..#..', '.#...', '.#...', '.#...'],
  '8': ['.###.', '#...#', '#...#', '.###.', '#...#', '#...#', '.###.'],
  '9': ['.###.', '#...#', '#...#', '.####', '....#', '...#.', '.##..'],
  '-': ['.....', '.....', '.....', '#####', '.....', '.....', '.....'],
  '°': ['.#.', '#.#', '.#.', '...', '...', '...', '...']
};

// Draws text on the display, one grid of dots per character; no glyph draws blank.
// lcdShow(lcd, '72°')
function lcdShow(lcdElement, text) {
  // every status read lands here, and a character is 35 dots to rebuild
  if (lcdElement.getAttribute('aria-label') === text) {
    return;
  }
  const glyphElements = [];
  for (const character of text) {
    let glyphRows = LCD_GLYPHS[character];
    if (!glyphRows) {
      glyphRows = LCD_GLYPHS[LCD_BLANK];
    }
    const glyphElement = makeElement('span', 'hvac__glyph');
    glyphElement.style.setProperty('--glyph-columns', glyphRows[0].length);
    for (const glyphRow of glyphRows) {
      for (const dot of glyphRow) {
        let dotClass = 'hvac__dot';
        if (dot === '#') {
          dotClass = 'hvac__dot is-lit';
        }
        glyphElement.appendChild(makeElement('span', dotClass));
      }
    }
    glyphElements.push(glyphElement);
  }
  lcdElement.replaceChildren(...glyphElements);
  lcdElement.setAttribute('aria-label', text);
}

// the setpoint on the display: "72°", or "--°" with none
function hvacShowSetpoint(hvacWindow) {
  let setpointText = NO_READING;
  if (hvacWindow.setpoint !== null) {
    setpointText = String(hvacWindow.setpoint);
  }
  lcdShow(hvacWindow.lcd, `${setpointText}°`);
}

//// changing settings ////

// Up or down a degree: shows at once, held in range, and the throttle sends it.
function hvacStepSetpoint(hvacWindow, step) {
  if (hvacWindow.setpoint === null) {
    return;
  }
  let wanted = hvacWindow.setpoint + step;
  if (wanted > SETPOINT_MAX) {
    wanted = SETPOINT_MAX;
  }
  if (wanted < SETPOINT_MIN) {
    wanted = SETPOINT_MIN;
  }
  if (wanted === hvacWindow.setpoint) {
    return;
  }
  hvacWindow.setpoint = wanted;
  hvacWindow.setpointPending = true;
  hvacShowSetpoint(hvacWindow);
  hvacWindow.sendSetpoint(wanted);
}

// Reports a setting the thermostat did not take; what is a gerund phrase. No reply at all
// was reported by sendCmd() already.
function hvacReportFailure(what, error, refusedText) {
  if (error === PICO_NO_REPLY) {
    return;
  }
  if (error === HVAC_OFFLINE) {
    reportNotConnected(what, 'The HVAC is offline.');
    return;
  }
  if (error === PICO_REFUSED) {
    reportException(what, refusedText);
    return;
  }
  reportException(what, `${error}.`);
}

// a one-number reply, parsed against the thermostat's errors
function hvacParseNumber(reply) {
  return parsePicoNumber(reply, hvacReplyError);
}

// Sends one setpoint. Its reply settles the display only when no press has come since; a
// refusal re-reads what the thermostat kept.
async function hvacSaveSetpoint(hvacWindow, value) {
  hvacWindow.sentSetpoint = value;
  const reply = await hvacRequest(`${HVAC_DEVICE}_target_set`, value);
  if (hvacWindow.closed === true) {
    return;
  }
  const { answer, error } = hvacParseNumber(reply);
  if (error !== '') {
    hvacReportFailure(`setting the HVAC to ${value}°F`, error,
      `The HVAC refused it: the setpoint runs ${SETPOINT_MIN} to ${SETPOINT_MAX}°F.`);
    hvacWindow.setpointPending = false;
    hvacRefresh(hvacWindow);
    return;
  }
  const confirmed = Number(answer);
  if (confirmed === hvacWindow.setpoint) {
    hvacWindow.setpointPending = false;
    hvacShowSetpoint(hvacWindow);
  }
}

// shuts a menu that is open, and answers whether it was
function hvacCloseIfOpen(menuId) {
  const menuElement = document.getElementById(menuId);
  if (menuElement.style.display !== 'block') {
    return false;
  }
  menuElement.style.display = 'none';
  return true;
}

// Mode or Fan: reads the thermostat first (Refresh spinner turning), marks the choice in
// force, and opens the menu. A second press closes it; a press elsewhere during the read takes
// the menu token and the menu stays shut.
async function hvacOpenChoiceMenu(hvacWindow, kind) {
  const setting = HVAC_SETTINGS[kind];
  if (hvacCloseIfOpen(setting.menuId) === true) {
    return;
  }
  removeDropdowns();
  const token = beginMenuRequest();
  await hvacRefresh(hvacWindow);
  if (hvacWindow.closed === true || !menuRequestCurrent(token)) {
    return;
  }
  const fields = hvacWindow.status;
  let selectedCode = null;
  let running = false;
  if (fields !== null) {
    selectedCode = fields[setting.field];
    running = setting.isRunning(fields);
  }
  setting.choices.forEach(choice => {
    const dot = document.getElementById(hvacChoiceDotId(kind, choice.code));
    const selected = choice.code === selectedCode;
    dot.classList.toggle(DOT_GREEN_CLASS, selected && running);
    dot.classList.toggle(DOT_YELLOW_CLASS, selected && !running);
  });
  openDropdown(setting.menuId);
}

// A Mode or Fan row: sets the choice, then reads the status back.
async function hvacSaveChoice(hvacWindow, kind, code) {
  const setting = HVAC_SETTINGS[kind];
  const reply = await hvacRequest(`${HVAC_DEVICE}_${setting.command}_set`, code);
  if (hvacWindow.closed === true) {
    return;
  }
  const error = hvacReplyError(reply);
  if (error !== '') {
    const choice = hvacChoice(kind, code);
    hvacReportFailure(`setting the HVAC ${setting.what} to ${choice.label}`,
      error, setting.refusedText);
  }
  hvacRefresh(hvacWindow);
}

// Brightness: reads the level (a spinner in the circle's icon's place), puts it on the
// slider and opens the menu. A second press closes it; a press elsewhere during the read, or a failed
// read, leaves it shut.
async function hvacOpenBrightnessMenu(hvacWindow) {
  if (hvacCloseIfOpen(HVAC_BACKLIGHT_MENU) === true) {
    return;
  }
  removeDropdowns();
  const token = beginMenuRequest();
  showSpinner(hvacWindow.brightnessText, hvacWindow.brightnessSpinner, true);
  const reply = await hvacRequest(`${HVAC_DEVICE}_backlight`);
  showSpinner(hvacWindow.brightnessText, hvacWindow.brightnessSpinner, false);
  if (hvacWindow.closed === true || !menuRequestCurrent(token)) {
    return;
  }
  const { answer, error } = hvacParseNumber(reply);
  if (error !== '') {
    hvacReportFailure('reading the HVAC backlight level', error, HVAC_READ_REFUSED);
    return;
  }
  hvacWindow.backlightSlider.value = answer;
  openDropdown(HVAC_BACKLIGHT_MENU);
}

// the slider, its thumb showing the bulbs, sends while dragged, throttled, and once more
// on release
function hvacWireBacklightSlider(hvacWindow) {
  const slider = hvacWindow.backlightSlider;
  addThumbIcon(slider.parentElement, slider, SLIDER_ICONS.brightness);
  followSliderLevels(slider, {
    throttle: hvacWindow.sendBacklight,
    whileDragged: (level) => {
      hvacWindow.sendBacklight(level);
    },
    onRelease: (level) => {
      hvacSaveBacklight(hvacWindow, level);
    }
  });
}

// sends one backlight level, reporting it when not taken
async function hvacSaveBacklight(hvacWindow, level) {
  const reply = await hvacRequest(`${HVAC_DEVICE}_backlight_set`, level);
  if (hvacWindow.closed === true) {
    return;
  }
  const { error } = hvacParseNumber(reply);
  if (error !== '') {
    hvacReportFailure(`setting the HVAC backlight to ${level}`, error,
      'The HVAC refused it: the backlight runs 0 to 255.');
  }
}

//// text colour ////

// Draws the colour set's swatch larger; an unknown code (null) leaves them all the same.
function hvacMarkColor(code) {
  markSwatches(HVAC_TEXT_COLORS.map(textColor => [
    hvacSwatchId(textColor.code),
    textColor.code === code
  ]));
}

// reads the display's colour into the swatches
async function hvacReadColor(hvacWindow) {
  hvacWindow.colorSeq += 1;
  const sequence = hvacWindow.colorSeq;
  const reply = await hvacRequest(`${HVAC_DEVICE}_color`);
  if (hvacWindow.closed === true || sequence !== hvacWindow.colorSeq) {
    return;
  }
  const { answer, error } = hvacParseNumber(reply);
  if (error !== '') {
    hvacReportFailure('reading the HVAC text colour', error, HVAC_READ_REFUSED);
    hvacMarkColor(null);
    return;
  }
  hvacMarkColor(answer);
}

// A swatch: marks it at once and sets it, then reads the read-out on show again. A colour
// not taken is reported and the swatches go back to what the thermostat kept.
async function hvacSaveColor(hvacWindow, textColor) {
  hvacWindow.colorSeq += 1;
  const sequence = hvacWindow.colorSeq;
  hvacMarkColor(textColor.code);
  const reply = await hvacRequest(`${HVAC_DEVICE}_color_set`, textColor.code);
  if (hvacWindow.closed === true) {
    return;
  }
  const error = hvacReplyError(reply);
  if (error !== '') {
    hvacReportFailure(`setting the HVAC text colour to ${textColor.label}`, error,
      'The HVAC refused it: the text colours run 0 to 14.');
    if (sequence === hvacWindow.colorSeq) {
      hvacReadColor(hvacWindow);
    }
  }
  hvacReadLog(hvacWindow, hvacWindow.logView);
}

//// status and log ////

// Settings: the display's colour, and the status first
function hvacOpenSettings(hvacWindow) {
  hvacReadColor(hvacWindow);
  hvacShowLog(hvacWindow, HVAC_STATUS_VIEW);
}

// Refresh under the settings: the colour and the read-out on show
function hvacRefreshSettings(hvacWindow) {
  hvacReadColor(hvacWindow);
  hvacShowLog(hvacWindow, hvacWindow.logView);
}

// Back: to the two panels, dropping a read in the air
function hvacBack(hvacWindow) {
  hvacWindow.logSeq += 1;
  hvacShowPanel(hvacWindow, 'main');
}

// the read-out the log box is not showing
function hvacOtherView(logView) {
  if (logView === HVAC_STATUS_VIEW) {
    return HVAC_LOG_VIEW;
  }
  return HVAC_STATUS_VIEW;
}

// the title's menu row: switches to the other read-out
function hvacSwitchView(hvacWindow) {
  hvacShowLog(hvacWindow, hvacOtherView(hvacWindow.logView));
}

// Shows a read-out in the log box, names it, and offers the other in the title's menu.
function hvacShowLog(hvacWindow, logView) {
  hvacWindow.logView = logView;
  hvacShowPanel(hvacWindow, 'log');
  hvacWindow.logTitle.textContent = logView.title;
  hvacWindow.viewIcon.className = logView.icon;
  const otherView = hvacOtherView(logView);
  hvacWindow.viewRowIcon.className = otherView.icon;
  hvacWindow.viewRowText.textContent = otherView.title;
  hvacWindow.logBox.value = 'Loading...';
  hvacWindow.logBox.scrollTop = 0;
  hvacReadLog(hvacWindow, logView);
}

// reads a read-out into the log box, over what it holds
function hvacReadLog(hvacWindow, logView) {
  readPicoLog(hvacWindow, hvacRequest, hvacReplyError, logView.command, logView.scrollToEnd);
}
