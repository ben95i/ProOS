// Automate - dropdown menus: opening and closing, drawing rows from text (drawMenu /
// createListItem), the request token that keeps a late reply out of the wrong menu, and
// the device menus. Rows are text, HOST|TYPE|NAME per line, or HOST|TYPE|NAME|ICON for a
// row with an icon before its label (menuRow() in utils.js).
// What only the page knows is handed in through configureMenus().

import { classDisplay, cleanString, splitMenuData, isNumeric, splitByDelimiter,
  sendCmd, makeElement, setSpinner, menuRow,
  indicator, requestThrottle, newestLevelSender, dropdownButtonTemplate, addThumbIcon,
  dropdownRefreshesStatus, buttonRefreshesStatus, rowSkipsStatusRefresh,
  STATUS_NO_REFRESH_CLASS, statusScopeOf,
  isOfflineReply, statusIcon, statusIconState, showStatusIcon } from './utils.js';
import { reportException, reportNotConnected, logError } from './error.js';
import { LED_EFFECTS, RELAX_SOUNDS } from './opts.js';
import { ledsAreOn, ledEffectMark, ledHostRows, ledHostReadings, ledStatesTogether,
  ledStateInSync, LED_EFFECT_PLAYING, LED_EFFECT_PAUSED, LED_EFFECT_NONE,
  LED_STATE_UNKNOWN, LED_HOSTS_ROUTE, LED_HOSTS_STATUS_COMMAND } from './ledstate.js';
import { subwooferVolumeEnabled, subwooferVolumeMode,
  SUBWOOFER_CLASS } from './volctrl.js';
import ToggleSwitch, { toggleSwitchCallback } from './switch.js';

//// page hooks ////

// Page hooks, null until configureMenus() sets them; a missing hook is done without.
const MENU_HOOKS = {
  // () => void: closes the menus other modules own (bookmarks, weather)
  closePageMenus: null,
  // (roomKey) => that room's config, or undefined
  roomConfig: null,
  // (roomKey) => void: a row of the room menu was picked
  onRoomPicked: null,
  // () => void: the TextScroll row of the LED effects menu was picked
  openTextScroll: null,
  // () => void: the More... row of the Pixels Controls menu was picked; server page
  // only, and without it the row is left off
  openPixels: null,
  // (settingName) => { get(), set(on) } for a 'chk' row, or undefined
  browserSetting: null,
  // (scope) => void: something was picked that has a status read again soon: the
  // status of that status scope ('room', 'pixels'), or every status for a null scope
  onStatusPick: null
};

// Sets the page hooks named in `hooks`.
export function configureMenus(hooks) {
  for (const hookName of Object.keys(MENU_HOOKS)) {
    if (typeof hooks[hookName] === 'function') {
      MENU_HOOKS[hookName] = hooks[hookName];
    }
  }
}

// Runs one page hook, or answers undefined when the page has not supplied it.
function callMenuHook(hookName, ...hookArguments) {
  const hook = MENU_HOOKS[hookName];
  if (typeof hook !== 'function') {
    return undefined;
  }
  return hook(...hookArguments);
}

//// status picks ////

// a menu's row: the rows drawMenu() draws, and the ones a button's template writes out
const MENU_ROW_SELECTOR = '.dd-content a';

function pickRefreshesStatus(element) {
  const rowElement = element.closest(MENU_ROW_SELECTOR);
  if (rowElement === null) {
    return buttonRefreshesStatus(element);
  }
  if (rowSkipsStatusRefresh(rowElement)) {
    return false;
  }
  return dropdownRefreshesStatus(rowElement);
}

// Tells the page (the onStatusPick hook) of a pick that has a status read again soon:
// pickRefreshesStatus() says which picks, and the status scope the pick is in
// (statusScopeOf()) which status, a pick outside every scope (a scene's) having them all
// read. element is what was picked or anything in it. The page calls it with every
// click's target, before the click closes the menus, and the rows that act on something
// other than a click call it themselves (a switch flipped, a slider let go).
// reportStatusPick(event.target)
export function reportStatusPick(element) {
  if (!pickRefreshesStatus(element)) {
    return;
  }
  const pickScope = statusScopeOf(element);
  callMenuHook('onStatusPick', pickScope);
}

//// menu request token ////

// Stamped by every menu request and checked on its reply: opening or closing a menu
// invalidates what is in the air, so a slow reply cannot wipe the menu on screen.
let menuDrawToken = 0;

// stamps a new request and answers its token
export function beginMenuRequest() {
  menuDrawToken += 1;
  return menuDrawToken;
}

// is this token still the newest, so that its reply may draw?
export function menuRequestCurrent(token) {
  return token === menuDrawToken;
}

//// dropdowns ////

// Closes every dropdown and takes down what was drawn in them.
export function removeDropdowns() {
  beginMenuRequest();
  classDisplay("dd-content", "none");
  removeDynMenus();
  destroyActiveSwitches();
  callMenuHook('closePageMenus');
}

// Opens a dropdown, or shuts it when open. Answers true when the caller should fill it.
export function openDropdown(menuId) {
  const menuElement = document.getElementById(menuId);
  if (!menuElement) {
    return false;
  }
  if (menuElement.style.display === 'block') {
    menuElement.style.display = 'none';
    return false;
  }
  removeDropdowns();
  menuElement.style.display = 'block';
  fitWindowMenu(menuElement);
  return true;
}

// the space left clear under a menu cut to fit, as under the prompt windows
const WINDOW_MENU_CLEAR_BOTTOM = 5;

// A prompt window stays put as the page scrolls, so a menu hanging from one past the
// screen's bottom edge could never be reached: it is cut to the height left on screen
// and scrolls inside. Answers whether the menu is in a window. Run after it is shown:
// fitWindowMenu(document.getElementById('textscrollcolor-menu'))
function fitWindowMenu(menuElement) {
  menuElement.style.maxHeight = '';
  menuElement.style.overflowY = '';
  if (!menuElement.closest('.prompt_win')) {
    return false;
  }
  const viewportHeight = window.innerHeight || document.documentElement.clientHeight;
  const lowestBottom = viewportHeight - WINDOW_MENU_CLEAR_BOTTOM;
  const menuBounds = menuElement.getBoundingClientRect();
  if (menuBounds.bottom <= lowestBottom) {
    return true;
  }
  const heightLeft = lowestBottom - menuBounds.top;
  menuElement.style.maxHeight = `${heightLeft}px`;
  menuElement.style.overflowY = 'auto';
  return true;
}

// Destroys the menus' toggle switches, which own pointer listeners.
export function destroyActiveSwitches() {
  App.activeSwitches.forEach(toggleSwitch => toggleSwitch.destroy());
  App.activeSwitches = [];
}

//// drawing a menu ////

// Draws a menu from HOST|TYPE|NAME rows, or HOST|TYPE|NAME|ICON for a row with an icon
// before its label, under the menu's own rows, then brings the menu into view
// (scrollMenuIntoView()).
// drawMenu('lr-inputs-usb|grnind|USB', 'lr-inputs')
export function drawMenu(data, menuId) {
  removeDynMenus();
  if (data === null || data === undefined) {
    // the request that came back empty has already reported why
    logError(`drawing the ${menuId} menu`, 'no data came back to draw');
    return;
  }
  if (!data || typeof data !== 'string') {
    reportException(`drawing the ${menuId} menu`, 'No data came back to draw.');
    return;
  }
  const menuElement = document.getElementById(menuId);
  if (!menuElement) {
    return;
  }
  const fragment = document.createDocumentFragment();
  const rowLines = splitMenuData(data);
  if (rowLines == "") {
    return;
  }
  for (let rowIndex = 0; rowIndex < rowLines.length; rowIndex++) {
    const rowLine = rowLines[rowIndex];
    if (rowLine === "") {
      continue;
    }
    const rowColumns = rowLine.split("|");
    // 0=Host, 1=Type, 2=Name, 3=Icon (optional)
    const hostColumn = rowColumns[0];
    const rowType = rowColumns[1];
    const rowLabel = rowColumns[2].trim();
    let rowIcon = '';
    if (rowColumns.length > 3) {
      rowIcon = rowColumns[3].trim();
    }
    const rowElement = createListItem(hostColumn, rowType, rowLabel, rowIndex, rowIcon);
    App.dynMenuNodes.push(rowElement);
    fragment.appendChild(rowElement);
  }
  menuElement.appendChild(fragment);
  scrollMenuIntoView(menuElement);
}

// Scrolls down to a menu that runs past the bottom of the viewport; a menu in a
// prompt window, which the page scrolls under, is cut to fit instead.
function scrollMenuIntoView(menuElement) {
  if (fitWindowMenu(menuElement)) {
    return;
  }
  const viewportHeight = window.innerHeight || document.documentElement.clientHeight;
  const menuBounds = menuElement.getBoundingClientRect();
  if (menuBounds.bottom <= viewportHeight) {
    return;
  }
  const pageScrollTop = window.pageYOffset || document.documentElement.scrollTop;
  const menuPageTop = menuBounds.top + pageScrollTop;
  // only move down, and never past the top of the menu
  if (menuPageTop > pageScrollTop) {
    window.scrollTo({ top: menuPageTop, behavior: 'smooth' });
  }
}

// Takes every drawn row out of the page, with its switches and pending slider send.
export function removeDynMenus() {
  if (App.dynMenuNodes.length === 0) {
    return;
  }
  throttledSliderSend.cancel();
  destroyActiveSwitches();
  App.dynMenuNodes.forEach(rowElement => rowElement.remove());
  App.dynMenuNodes.length = 0;
}

//// menu rows ////

// The indicator type of a row whose item is running: a green play in the dot's place
// and at its size. An LED menu's running effect has it (ledEffectIndicator()).
export const PLAYING_INDICATOR = 'playind';
// the indicator type of a row that shows no indicator
const NO_INDICATOR = 'noind';

// the dot class each indicator type draws
const INDICATOR_CLASSES = {
  [NO_INDICATOR]: '',
  'blkind': '',
  'grnind': 'ind_dot_green',
  'ylwind': 'ind_dot_yellow',
  'redind': 'ind_dot_red',
  [PLAYING_INDICATOR]: 'ind_dot_play'
};

// the glyph an indicator type holds, which its class draws in the dot's place (dropdowns.css)
const INDICATOR_GLYPHS = {
  [PLAYING_INDICATOR]: 'fas fa-play'
};

// the icon an 'on', 'off' or 'pause' row carries
const ACTION_ROW_ICONS = {
  'on': 'fad fa-toggle-on',
  'off': 'fad fa-toggle-off',
  'pause': 'fad fa-pause'
};

// slider rows
const SLIDER_MIN = 0;
const SLIDER_MAX = 255;
const SLIDER_STEP = 1;

// A dragged slider sends at most this often; one throttle serves every slider.
export const SLIDER_MS = 80;

// The icons a slider's thumb shows (addThumbIcon() in utils.js), the low one on the
// bottom half of its range and the high one from halfway up, and the off one, if given, at
// level 0. Every brightness slider (the lamps, the bed, the Pixels, the thermostat's
// backlight) shows the bulbs, struck through at 0. The twinkle icons are the main menu's
// stars slider's, one per zone: the stars through the twinkle zone, struck through at no
// twinkling (icon-slash in dropdowns.css, as the kit has no slashed stars), and a
// meteor through the warp zone, where the stars fly outward. The meteor begins at the
// warp zone's first level, just past the slider's middle, not at the icons' usual
// halfway point, which the twinkle zone's top level still belongs to.
const TWINKLE_HIGH_FRACTION = 129 / 255;
export const SLIDER_ICONS = {
  brightness: { off: 'fad fa-lightbulb-slash', low: 'fad fa-lightbulb', high: 'fad fa-lightbulb-on' },
  speed: { low: 'fad fa-turtle', high: 'fad fa-rabbit-fast' },
  twinkle: {
    off: 'fad fa-stars icon-slash',
    low: 'fad fa-stars',
    high: 'fad fa-meteor',
    highFraction: TWINKLE_HIGH_FRACTION
  }
};

// The Pixels sliders, in the Controls menu and in the Pixels window (pixelsctrl.js): their
// label for screen readers, the LED route their level is sent to (/api/leds/<command>?value=<0-255>),
// and their thumb's icons. The speed runs from the slowest at its left end up to real speed at its right
// end, where it starts (SPEED_LEVEL_REAL in rpi/effects/effectspeed.h).
export const PIXELS_SPEED_REAL = 255;
export const PIXELS_SLIDERS = {
  brightness: {
    label: 'Brightness',
    command: 'brightness',
    icons: SLIDER_ICONS.brightness
  },
  speed: {
    label: 'Speed',
    command: 'speed',
    icons: SLIDER_ICONS.speed
  }
};
// the Controls menu's row type for each Pixels slider
const PIXELS_SLIDER_ROWS = {
  'pixelsbrightness': PIXELS_SLIDERS.brightness,
  'pixelsspeed': PIXELS_SLIDERS.speed
};
// every slider row's levels, in the order they were set
const sendNewestLevel = newestLevelSender(sendCmd);
const throttledSliderSend = requestThrottle((route, command, level) => {
  sendNewestLevel(route, command, level);
}, SLIDER_MS);
// a dragged setting slider ('chkslider') saves and applies at the same pace
const throttledSettingSet = requestThrottle((setting, level) => {
  setting.set(level);
}, SLIDER_MS);

// the switch a 'chk' row draws
const SETTING_SWITCH_WIDTH = '54px';
const SETTING_SWITCH_HEIGHT = '26px';

// the Pixels' Effects menu's id, and the row type of its effects
const LED_EFFECT_MENU = 'ledeffectmenu';
// the effect of LED_EFFECTS that has the server pick one, which no host names as its own
const LED_SHUFFLE_EFFECT = 'shuffle';
// the effect of LED_EFFECTS whose row opens the text scroller
const LED_TEXT_SCROLL_EFFECT = 'textscroll';
// the bedroom's Relax menu's id, and the row type of its sounds
const RELAX_MENU = 'relaxmenu';
// the row type of the Relax menu's Stop row
const RELAX_STOP_ROW = 'relaxstop';
// The relax sounds' player in the bedroom's status (nodeapi/bedrm.js): the device whose
// status icon the Relax button shows, which the Relax menu reads and its rows paint
export const RELAX_STATUS_ID = 'relax';
// the row that opens a colour picker (buildColorPickerRow)
export const COLOR_PICKER_ROW = 'colorpicker';
// a colour picker row's first field while a colour is what its device shows
const COLOR_PICKER_ACTIVE = '1';

// Row type -> the function that fills the row in; any other type is a status row.
const ROW_BUILDERS = {
  [LED_EFFECT_MENU]: buildLedEffectRow,
  'pixelsmore': buildPixelsMoreRow,
  'pixelsbrightness': buildSliderRow,
  'pixelsspeed': buildSliderRow,
  'room': buildRoomRow,
  [RELAX_MENU]: buildRelaxRow,
  [RELAX_STOP_ROW]: buildRelaxStopRow,
  'link': buildLinkRow,
  [COLOR_PICKER_ROW]: buildColorPickerRow,
  'chk': buildSettingRow,
  'chkslider': buildSettingSliderRow,
  'slider': buildSliderRow,
  'slideron': buildSliderRow,
  'subs': buildSubwooferRow,
  'toggle': buildToggleRow,
  'on': buildActionRow,
  'off': buildActionRow,
  'pause': buildActionRow
};

// Builds one row. hostColumn is plain data, or VALUE~HOST~COMMAND for rows that send,
// HOST being the device's route; a 'cmd' row may add ~COMMANDVALUE, the value its
// command is sent with (cmd~bathrm/light~bthr-light1_main_mode_set~2). rowIcon, when
// given, is an icon's classes drawn before the label ('fad fa-turntable').
function createListItem(hostColumn, rowType, rowLabel, rowIndex, rowIcon = '') {
  const rowElement = document.createElement('a');
  const [value, host, command, commandValue = ''] = hostColumn.split("~");
  rowElement.id = "menu-" + rowIndex;
  if (rowIcon === '') {
    rowElement.innerText = rowLabel;
  } else {
    rowElement.appendChild(iconLabel(rowIcon, rowLabel));
  }
  const row = {
    element: rowElement,
    type: rowType,
    label: rowLabel,
    value: value,
    host: host,
    command: command,
    commandValue: commandValue
  };
  let buildRow = buildStatusRow;
  if (Object.prototype.hasOwnProperty.call(ROW_BUILDERS, rowType)) {
    buildRow = ROW_BUILDERS[rowType];
  }
  buildRow(row);
  return rowElement;
}

// A row's label with its icon before it, the icon in a fixed-width column so the labels
// of a menu line up: <span class="menu-icon-label"><i class="fad fa-turntable"></i>Phono</span>
function iconLabel(iconClasses, labelText) {
  const labelElement = makeElement('span', 'menu-icon-label');
  labelElement.appendChild(makeElement('i', iconClasses));
  labelElement.appendChild(document.createTextNode(labelText));
  return labelElement;
}

// the server's answer when LED hosts did not take a command, then their names
const LED_NO_ANSWER = 'No answer from';
// The LED routes (nodeapi/ledparser.js): these commands are routes of their own below
// /api/leds/, and any other is an effect played below /api/leds/play/.
const LED_ROUTE = 'leds';
const LED_PLAY_ROUTE = 'leds/play';
const LED_CONTROL_COMMANDS = ['stop', 'pause', 'shuffle'];

// Sends an LED command to every host, reporting any that did not answer as Not
// connected. sendLeds('stop'); sendLeds('maze'); sendLeds('textscroll', base64)
export async function sendLeds(command, value = '') {
  let route = LED_PLAY_ROUTE;
  if (LED_CONTROL_COMMANDS.includes(command)) {
    route = LED_ROUTE;
  }
  const reply = await sendCmd(route, command, value);
  if (typeof reply === 'string' && reply.startsWith(LED_NO_ANSWER)) {
    reportNotConnected(`sending the LED command ${command}`, `${reply}.`);
  }
  return reply;
}

// LED effects menu: a row plays its effect, and shows the indicator named in its second
// field (ledEffectMenuRows()); TextScroll opens the scroller, so its row is left out of
// the status refresh (the scroller's Send plays it).
// menuRow('maze~playind', LED_EFFECT_MENU, 'Maze')
function buildLedEffectRow(row) {
  if (row.value == LED_SHUFFLE_EFFECT) {
    row.element.appendChild(makeElement('i', 'fad fa-random'));
  }
  if (row.value == LED_TEXT_SCROLL_EFFECT) {
    row.element.classList.add(STATUS_NO_REFRESH_CLASS);
  }
  appendIndicator(row.element, row.host, row.label);
  row.element.addEventListener("click", function() {
    if (row.value == LED_TEXT_SCROLL_EFFECT) {
      callMenuHook('openTextScroll');
    } else {
      sendLeds(row.value);
    }
  });
}

// Pixels Controls menu's More... row, which opens the Pixels window and so is left out of
// the status refresh
function buildPixelsMoreRow(row) {
  row.element.classList.add(STATUS_NO_REFRESH_CLASS);
  row.element.appendChild(makeElement('i', 'fad fa-cog'));
  row.element.addEventListener("click", function() {
    callMenuHook('openPixels');
  });
}

// Room menu row: picks the room, with the room's icon on the right.
function buildRoomRow(row) {
  const roomConfig = callMenuHook('roomConfig', row.value);
  if (roomConfig && roomConfig.icon) {
    row.element.appendChild(makeElement('i', roomConfig.icon));
  }
  row.element.addEventListener("click", function() {
    callMenuHook('onRoomPicked', row.value);
  });
}

// the bedroom's relax sound routes (nodeapi/bedrm.js), and their answer when it worked
const RELAX_ROUTE = 'bedrm/relax';
const RELAX_OK = 'OK';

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

// relax sounds row: plays its sound
function buildRelaxRow(row) {
  row.element.addEventListener("click", function() {
    showRelaxPick('starting');
    sendRelax('play', { sound: row.value });
  });
}

// relax sounds row that stops whatever is playing
function buildRelaxStopRow(row) {
  row.element.addEventListener("click", function() {
    showRelaxPick('off');
    sendRelax('stop');
  });
  row.element.appendChild(makeElement('i', 'fad fa-stop icon-red'));
}

// Colour picker row: a palette after its label, green while a colour is what the device
// shows (the first field 1, else 0). The row takes its second field as its element id,
// so the listener its module registered for that id (registerListeners()) opens the
// picker, and it is left out of the status refresh, as it only opens a window.
// menuRow('1~bed_leds-colorprompt', COLOR_PICKER_ROW, 'Picker')
function buildColorPickerRow(row) {
  row.element.id = row.host;
  row.element.classList.add(STATUS_NO_REFRESH_CLASS);
  const paletteIcon = makeElement('i', 'fad fa-palette');
  if (row.value === COLOR_PICKER_ACTIVE) {
    paletteIcon.classList.add('icon-green');
  }
  row.element.appendChild(paletteIcon);
}

// URL row: a plain link to its first field
function buildLinkRow(row) {
  row.element.classList.add('norm-cursor');
  row.element.href = row.value;
}

// Checkbox row for a browser-side setting: the page supplies its read and write, keyed
// by the first field. The label is the icon.
function buildSettingRow(row) {
  const setting = callMenuHook('browserSetting', row.value);
  if (!setting) {
    return;
  }
  row.element.classList.add('menu-checkbox');
  row.element.classList.add('nohide');
  row.element.classList.add('no-hover');
  row.element.innerText = '';
  row.element.appendChild(makeElement('i', row.label));
  const switchCommand = `${row.value}-`;
  const settingSwitch = new ToggleSwitch(row.element, {
    id: `setting-${row.value}`,
    checked: setting.get() === true,
    width: SETTING_SWITCH_WIDTH,
    height: SETTING_SWITCH_HEIGHT,
    cmdHost: 'local',
    command: switchCommand,
    onToggle: (payload) => setting.set(payload.cmd === `${switchCommand}on`)
  });
  settingSwitch.activate();
  App.activeSwitches.push(settingSwitch);
}

// Slider row for a browser-side setting: the page supplies its read, write and thumb
// icons (the bulbs when it names none), keyed by the first field, and nothing is sent.
// The level, 0-255, is saved and applied while dragged, throttled, and once more on
// release so the last one lands.
function buildSettingSliderRow(row) {
  const setting = callMenuHook('browserSetting', row.value);
  if (!setting) {
    return;
  }
  const slider = document.createElement('input');
  slider.classList.add('slider-wide');
  slider.type = 'range';
  slider.min = SLIDER_MIN;
  slider.max = SLIDER_MAX;
  slider.value = setting.get();
  slider.step = SLIDER_STEP;
  slider.addEventListener('input', (event) => {
    throttledSettingSet(setting, Number(event.target.value));
  });
  slider.addEventListener('change', (event) => {
    throttledSettingSet.cancel();
    setting.set(Number(event.target.value));
  });
  row.element.appendChild(slider);
  row.element.classList.add('slider-wide_container');
  row.element.classList.add('no-hover');
  // a press on the slider must not close the menu it sits in
  row.element.classList.add('nohide');
  let thumbIcons = SLIDER_ICONS.brightness;
  if (setting.icons) {
    thumbIcons = setting.icons;
  }
  addThumbIcon(row.element, slider, thumbIcons);
}

// on a slider row that goes with its menu's switch (a 'slideron' row)
const SLIDER_WHILE_ON_CLASS = 'slider-while-on';

// Slider row, at the first field's level, its thumb showing the bulbs, or a Pixels
// slider's own icons. Sends while dragged, throttled, and once more on release so the
// last one lands. A 'slideron' row is taken out when its menu's switch is turned off.
// The Pixels' sliders are left out of the status refresh, as no brightness or speed
// turns the pixels on or off: a brightness of 0 is the pixels' least light.
function buildSliderRow(row) {
  const slider = document.createElement('input');
  slider.classList.add("slider-wide");
  slider.type = 'range';
  slider.min = SLIDER_MIN;
  slider.max = SLIDER_MAX;
  slider.value = row.value;
  slider.step = SLIDER_STEP;
  sendSliderLevel(slider, row);
  if (row.type === 'slideron') {
    row.element.classList.add(SLIDER_WHILE_ON_CLASS);
  }
  row.element.appendChild(slider);
  row.element.classList.add('slider-wide_container');
  row.element.classList.add('no-hover');
  let thumbIcons = SLIDER_ICONS.brightness;
  const pixelsSlider = PIXELS_SLIDER_ROWS[row.type];
  if (pixelsSlider) {
    thumbIcons = pixelsSlider.icons;
  }
  if (pixelsSlider) {
    row.element.classList.add(STATUS_NO_REFRESH_CLASS);
  }
  addThumbIcon(row.element, slider, thumbIcons);
}

// The command a slider row sends its level with: a Pixels slider's own LED route
// (leds/brightness), or <command>_set: sliderCommand({ command: 'wl1_dual' }) -> 'wl1_dual_set'
function sliderCommand(row) {
  if (PIXELS_SLIDER_ROWS[row.type]) {
    return row.command;
  }
  return `${row.command}_set`;
}

// A slider row's sends: its level as the value of sliderCommand() on its host's route
// while dragged, throttled, and once more on release so the last one lands, always after
// the ones before it. The release counts as a pick of the menu's item (reportStatusPick()).
function sendSliderLevel(slider, row) {
  const command = sliderCommand(row);
  slider.addEventListener('input', (event) => {
    throttledSliderSend(row.host, command, event.target.value);
  });
  slider.addEventListener('change', (event) => {
    throttledSliderSend.cancel();
    sendNewestLevel(row.host, command, event.target.value);
    reportStatusPick(row.element);
  });
}

// Subwoofer row: red while the volume buttons control the subwoofers; a press flips it.
function buildSubwooferRow(row) {
  const subwooferMode = subwooferVolumeEnabled(App.currentRoom);
  if (subwooferMode === true) {
    row.element.classList.add(SUBWOOFER_CLASS);
  } else {
    row.element.classList.remove(SUBWOOFER_CLASS);
  }
  row.element.addEventListener("click", function() {
    subwooferVolumeMode(App.currentRoom, !subwooferMode);
  });
}

// Takes the 'slideron' sliders out of the menu a switch's row is in, with any level still
// waiting to be sent
function removeSlidersWhileOn(row) {
  const menuElement = row.element.parentElement;
  sendNewestLevel.drop(row.host, sliderCommand(row));
  menuElement.querySelectorAll(`.${SLIDER_WHILE_ON_CLASS}`).forEach(sliderRow => {
    throttledSliderSend.cancel();
    sliderRow.remove();
  });
}

// Switch row for a device that is on (1) or off (0). A flip counts as a pick of the
// menu's item (reportStatusPick()): the switch keeps its click from the page.
function buildToggleRow(row) {
  row.element.classList.add('no-hover');
  const toggleSwitch = new ToggleSwitch(row.element, {
    id: `${row.host}-${row.command}`,
    checked: row.value === '1',
    cmdHost: row.host,
    command: row.command,
    onToggle: (payload) => {
      if (payload.cmd === `${row.command}off`) {
        removeSlidersWhileOn(row);
      }
      toggleSwitchCallback(payload);
      reportStatusPick(row.element);
    }
  });
  toggleSwitch.activate();
  App.activeSwitches.push(toggleSwitch);
}

// 'on', 'off' and 'pause' rows: an icon, and the row's command sent to its host's route on
// press. A command for the Pixels goes to every LED host (sendLeds()), so a host that
// did not take it is reported.
function buildActionRow(row) {
  row.element.appendChild(makeElement('i', ACTION_ROW_ICONS[row.type]));
  row.element.addEventListener("click", function() {
    if (row.host === LED_ROUTE) {
      sendLeds(row.command);
      return;
    }
    sendCmd(row.host, row.command);
  });
}

// Draws an indicator at the end of a row: a dot in the type's colour, or the type's
// glyph in the dot's place (PLAYING_INDICATOR). A type with no indicator (NO_INDICATOR),
// or one that is no indicator type, draws nothing.
// appendIndicator(rowElement, 'grnind', 'Maze')
function appendIndicator(rowElement, indicatorType, rowLabel) {
  if (!Object.prototype.hasOwnProperty.call(INDICATOR_CLASSES, indicatorType)) {
    return;
  }
  if (indicatorType === NO_INDICATOR) {
    return;
  }
  const indicatorDot = makeElement('span', 'ind_dot');
  const dotColorClass = INDICATOR_CLASSES[indicatorType];
  if (dotColorClass !== '') {
    indicatorDot.classList.add(dotColorClass);
  }
  if (Object.prototype.hasOwnProperty.call(INDICATOR_GLYPHS, indicatorType)) {
    indicatorDot.appendChild(makeElement('i', INDICATOR_GLYPHS[indicatorType]));
  }
  indicatorDot.id = "ind-" + rowLabel;
  rowElement.appendChild(indicatorDot);
}

// Status row with its type's indicator (appendIndicator()); any other type is a bare
// label. A 'cmd' row sends its command, with its value if it has one, when pressed.
function buildStatusRow(row) {
  if (!Object.prototype.hasOwnProperty.call(INDICATOR_CLASSES, row.type)) {
    return;
  }
  if (row.value == 'cmd') {
    row.element.addEventListener("click", function() {
      sendCmd(row.host, row.command, row.commandValue);
    });
  }
  appendIndicator(row.element, row.type, row.label);
}

//// rows the device menus share ////

// the one red row a menu shows for an answer it cannot read
export function menuErrorRow(menuId) {
  return menuRow(`${menuId}-error`, 'redind', 'Error');
}

// the one black row a menu shows while its device is off
export function menuOfflineRow(menuId) {
  return menuRow(`${menuId}-offline`, 'blkind', 'Offline');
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

// One row per choice, green on the selected one. choices: [{ code, cmd, label }], where
// code is what the device answers while that choice is live, plus value when the
// command is sent with one, and icon when the row shows one before its label
// ('fad fa-turntable'). selectedIndicator is the selected row's indicator type when
// it is not green ('ylwind' for yellow, PLAYING_INDICATOR for a play).
export function inputMenuRows(target, selectedCode, choices, selectedIndicator = indicator(true)) {
  let rows = '';
  choices.forEach(choice => {
    let rowIndicator = indicator(false);
    if (selectedCode == choice.code) {
      rowIndicator = selectedIndicator;
    }
    let commandColumn = `cmd~${target}~${choice.cmd}`;
    if (choice.value !== undefined) {
      commandColumn = `${commandColumn}~${choice.value}`;
    }
    rows += menuRow(commandColumn, rowIndicator, choice.label, choice.icon);
  });
  return rows;
}

//// rows the LED menus share ////

// The indicator of the effect an LED state shows, by its mark (ledEffectMark() in
// ledstate.js): a green play while it runs, a green dot while it is paused with the
// LEDs still lit
const LED_EFFECT_INDICATORS = {
  [LED_EFFECT_PLAYING]: PLAYING_INDICATOR,
  [LED_EFFECT_PAUSED]: indicator(true)
};

// The Off and Pause rows every LED menu opens with (the bedroom's Ambient, the Pixels'
// Controls), from an LED state (ledstate.js): Off only while the LEDs are on (lit, or
// an effect running through a dark frame) and Pause only while an effect is running.
// commands names the LEDs' route and the commands the two rows send.
// ledPowerRows(state, { route: 'bedrm/bed', off: 'bed_leds_off', pause: 'bed_leds_pause' })
export function ledPowerRows(state, commands) {
  let rows = '';
  if (ledsAreOn(state)) {
    rows += menuRow(`cmd~${commands.route}~${commands.off}`, 'off', 'Off');
  }
  if (state.running) {
    rows += menuRow(`cmd~${commands.route}~${commands.pause}`, 'pause', 'Pause');
  }
  return rows;
}

// The indicator type of an effect's row in an LED menu, from the LED state: a green
// play on the effect that is running, a green dot on one paused with the LEDs still
// lit, and a black dot on every other. effect is the name the LEDs' state knows the
// row's effect by (shown): a command, 'bed_leds_au', or an effect's name, 'maze'.
// ledEffectIndicator({ lit: true, level: '128', shown: 'maze', running: true }, 'maze') -> 'playind'
// ledEffectIndicator({ lit: true, level: '128', shown: 'maze', running: true }, 'noise') -> 'blkind'
export function ledEffectIndicator(state, effect) {
  const effectMark = ledEffectMark(state);
  if (effectMark === LED_EFFECT_NONE) {
    return indicator(false);
  }
  if (state.shown !== effect) {
    return indicator(false);
  }
  return LED_EFFECT_INDICATORS[effectMark];
}

//// device menus ////

// What every LED host's pixels do, from the LED hosts' status as the API answered it
// (ledHostReadings() in ledstate.js), or null for an answer that holds no host list.
// pixelsReadings({ hosts: [{ name: 'LEDwall', value: '1~128~maze~1', speed: 255, unanswered: false }] })
//   -> { answeredHosts: [{ name: 'LEDwall', state: {…}, speed: 255 }], failedHosts: [] }
function pixelsReadings(reply) {
  const hostRows = ledHostRows(reply);
  if (hostRows === null) {
    return null;
  }
  return ledHostReadings(hostRows);
}

// The one LED state the Effects menu marks its rows from: the hosts' own while they
// are in sync (ledStateInSync()), and null while they differ or any host's state is
// not known (it gave none, or the read failed), so no row is marked for what only
// some of the pixels do.
function pixelsStateInSync(reply) {
  const readings = pixelsReadings(reply);
  if (readings === null) {
    return null;
  }
  if (readings.failedHosts.length > 0) {
    return null;
  }
  const ledStates = readings.answeredHosts.map(host => host.state);
  return ledStateInSync(ledStates);
}

// The Effects menu's rows, one per effect in LED_EFFECTS (opts.js), each with its
// indicator from the state the hosts share (ledEffectIndicator()), as the bedroom's
// Ambient menu marks its effects: a green play on the one running, a green dot on
// one paused, a black dot on every other. With no shared state (null) no row has an
// indicator, and Shuffle never has one, as it is no effect of its own.
function ledEffectMenuRows(syncedState) {
  let rows = '';
  LED_EFFECTS.forEach(([effectCommand, effectName]) => {
    let rowIndicator = NO_INDICATOR;
    if (syncedState !== null && effectCommand !== LED_SHUFFLE_EFFECT) {
      rowIndicator = ledEffectIndicator(syncedState, effectCommand);
    }
    rows += menuRow(`${effectCommand}~${rowIndicator}`, LED_EFFECT_MENU, effectName);
  });
  return rows;
}

// The Pixels group's Effects menu: one row per effect in LED_EFFECTS, which plays it,
// or opens the scroller for TextScroll (buildLedEffectRow). One request reads what
// every LED host's pixels do (the LED hosts' status), and the rows are marked from it
// while the hosts are in sync.
export function showLedEffectMenu() {
  openDeviceMenu({
    menu: LED_EFFECT_MENU,
    target: LED_HOSTS_ROUTE,
    cmd: LED_HOSTS_STATUS_COMMAND,
    build: (reply) => ledEffectMenuRows(pixelsStateInSync(reply))
  });
}

// The Pixels' Controls menu: its id's name, the commands its Off and Pause rows send
// (ledPowerRows()), and its last row's label
const PIXELS_CONTROL_MENU = 'fc_leds';
const PIXELS_POWER_COMMANDS = {
  route: LED_ROUTE,
  off: 'stop',
  pause: 'pause'
};
const PIXELS_MORE_LABEL = 'More...';

// The Controls menu's Off, Pause and slider rows from what the LED hosts do
// (pixelsReadings()). Off and Pause go by the hosts together (ledStatesTogether()), a
// host whose state is not known counting as lit and running, as it may be. The
// sliders start at the first answered host's brightness and speed (none from a Pi
// that gives no speed, which leaves its slider off). With no host's state known, an
// Error row stands over Off and Pause, and there are no sliders.
function pixelsControlRows(readings) {
  let answeredHosts = [];
  let failedHosts = [];
  if (readings !== null) {
    answeredHosts = readings.answeredHosts;
    failedHosts = readings.failedHosts;
  }
  if (answeredHosts.length === 0) {
    return menuErrorRow(PIXELS_CONTROL_MENU) + ledPowerRows(LED_STATE_UNKNOWN, PIXELS_POWER_COMMANDS);
  }
  const ledStates = answeredHosts.map(host => host.state);
  failedHosts.forEach(() => ledStates.push(LED_STATE_UNKNOWN));
  let rows = ledPowerRows(ledStatesTogether(ledStates), PIXELS_POWER_COMMANDS);
  const firstHost = answeredHosts[0];
  const brightnessLevel = firstHost.state.level;
  rows += menuRow(`${brightnessLevel}~${LED_ROUTE}~${PIXELS_SLIDERS.brightness.command}`, 'pixelsbrightness', '');
  if (firstHost.speed !== null) {
    rows += menuRow(`${firstHost.speed}~${LED_ROUTE}~${PIXELS_SLIDERS.speed.command}`, 'pixelsspeed', '');
  }
  return rows;
}

// The Pixels group's Controls menu, drawn from one request, the LED hosts' status: Off
// while any host's pixels are on and Pause while any runs an effect, as the bedroom's
// Ambient menu offers them, the brightness slider and under it the speed slider, and
// on the server More..., which opens the Pixels window. More... is there even when no
// host answered: the Pixels window shows which are down.
export function showPixelsControlMenu() {
  openDeviceMenu({
    menu: `${PIXELS_CONTROL_MENU}-menu`,
    spinner: PIXELS_CONTROL_MENU,
    target: LED_HOSTS_ROUTE,
    cmd: LED_HOSTS_STATUS_COMMAND,
    build: (reply) => {
      let menuData = pixelsControlRows(pixelsReadings(reply));
      if (MENU_HOOKS.openPixels !== null) {
        menuData += menuRow(PIXELS_CONTROL_MENU, 'pixelsmore', PIXELS_MORE_LABEL);
      }
      return menuData;
    }
  });
}

// The bedroom's Relax menu: one row per sound in RELAX_SOUNDS (opts.js), which plays it
// (buildRelaxRow), under a Stop row while there is a sound to stop (relaxSoundToStop()).
// Nothing is read to draw it: what the player does is on the Relax button's status icon.
export function showRelaxMenu() {
  if (!openDropdown(RELAX_MENU)) {
    return;
  }
  let menuData = '';
  if (relaxSoundToStop()) {
    menuData = menuRow('stop', RELAX_STOP_ROW, 'Stop');
  }
  RELAX_SOUNDS.forEach(([sound, soundName]) => {
    menuData += menuRow(sound, RELAX_MENU, soundName);
  });
  drawMenu(menuData, RELAX_MENU);
}

// the ids of a device menu button's label and spinner, for dropdownButtonTemplate()
export function spinnerIds(name) {
  return { textId: `${name}-text`, spinnerId: `${name}-spinner` };
}

// Opens a device menu with the button's spinner turning, asks the device for its state
// and draws the rows build(reply) answers. config: menu, target (the device's route,
// livingrm/lamp), cmd, build, and optional spinner (the name in spinnerIds(), by default
// the menu). build is given a text answer with its line endings stripped, and any
// other answer (an object, or null for a failed request) as it came.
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
    const menuData = config.build(reply);
    setSpinner(textId, spinnerId, false);
    // another menu opened meanwhile: drawing would wipe its rows
    if (!menuRequestCurrent(token)) {
      return;
    }
    if (menuData === '') {
      removeDynMenus();
      return;
    }
    drawMenu(menuData, config.menu);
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
        return menuErrorRow(config.menu);
      }
      if (Number(reply) === config.offCode) {
        return menuOfflineRow(config.menu);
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

// Dual menus whose slider is there only while the device is on: the bedroom PC's, whose
// switch is the PC and whose slider its display, 0 turning only the display off. They
// answer no level while off, or while it is not known.
const SLIDER_WHILE_ON_MENUS = ['brpc_dual'];

// A power menu's button and dropdown, with the status icons of the devices named in
// statusIds (none by default). statusRefresh true has a pick in the menu of a button
// with no status icon read the room's status again all the same:
// powerButtonTemplate('brlamp1', 'fad fa-lamp-desk', 'Dresser', ['desk-lamp'])
export function powerButtonTemplate(name, icon, label, statusIds = [], statusRefresh = false) {
  return dropdownButtonTemplate({
    buttonId: `btn-power-${name}`,
    icon: icon,
    label: label,
    ...spinnerIds(name),
    statusIds: statusIds,
    statusRefresh: statusRefresh,
    menuId: `${name}-menu`
  });
}

// Handlers for power menu buttons of one target route, in the shape registerListeners() takes.
// powerListeners('bedrm/hub', ['brmacs']) -> { 'btn-power-brmacs': () => showPowerMenu('bedrm/hub', 'brmacs') }
export function powerListeners(target, names) {
  const listeners = {};
  names.forEach(name => {
    listeners[`btn-power-${name}`] = () => showPowerMenu(target, name);
  });
  return listeners;
}

// The switch and / or slider rows from the device's answer: state, and the level after
// it for a dual menu. '' when there is nothing to draw.
function powerMenuRows(menu, target, state, level) {
  const isDualToggleSlider = menu.endsWith('_dual');
  let rows = '';
  if (state == '1' || state == '0') {
    rows += menuRow(`${state}~${target}~${menu}`, 'toggle', '');
  }
  if (SLIDER_WHILE_ON_MENUS.includes(menu)) {
    if (isNumeric(level)) {
      rows += menuRow(`${level}~${target}~${menu}`, 'slideron', '');
    }
    return rows;
  }
  if (isDualToggleSlider) {
    rows += menuRow(`${level}~${target}~${menu}`, 'slider', '');
  }
  return rows;
}

// Opens a device's power menu: asks the `target` route for the state of `menu` and draws
// a switch, a slider or both from the answer, or Waking... / Sleeping... for a PC in
// between.
// showPowerMenu('livingrm/lamp', 'wl1_dual')
export function showPowerMenu(target, menu) {
  openDeviceMenu({
    menu: `${menu}-menu`,
    spinner: menu,
    target: target,
    cmd: menu,
    build: (reply) => {
      let menuData = '';
      const [state, level] = splitByDelimiter(reply, '~');
      const powerChange = POWER_CHANGE_ROWS[state];
      if (powerChange) {
        menuData += menuRow(`${menu}-${state}`, 'noind', powerChange.label, powerChange.icon);
      } else if (isNumeric(state) === false) {
        menuData += menuErrorRow(menu);
      } else {
        menuData += powerMenuRows(menu, target, state, level);
      }
      return menuData;
    }
  });
}
