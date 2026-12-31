// Automate - the Pixels (server + LED Pi): everything the Pixels group has but the
// colour prompt itself (colorprompt.js) and the LED text scroller (txtscroll.js).
//   the group    the group's three buttons (Picker, Controls, Effects) as main.js draws
//                them into the main grid, their listeners, and what they take from the
//                page (setPixelsPage())
//   the menus    the Controls menu (Off, Pause, the brightness and speed sliders,
//                More...) and the Effects menu, both drawn as they open from what every
//                LED host's pixels do, and what they send to the LED hosts (sendLeds()),
//                which the LED text scroller sends through as well. The text scroller
//                is handed to the Effects menu as it opens.
//   the status   the three buttons' status icons, kept current from the LED hosts'
//                status (PixelsStateManager)
//   the window   the Pixels window, which the Controls menu's More... opens on the
//                server page: every LED host with its own brightness and speed

import { makeElement, onDemandModule } from '../core/utils.js';
import { sendCmd, requestThrottle } from '../core/api.js';
import { registerListeners, promptWindow, onButtons, gridButtonTemplate,
  dropdownButtonTemplate, closeButtonTemplate, showSpinner, windowTitleTemplate,
  SETTINGS_WINDOW_CLASS, spinnerIds } from '../core/buttons.js';
import { SLIDER_ICONS, makeIconSlider } from '../core/widgets.js';
import { reportNotConnected } from '../core/error.js';
import { LED_EFFECTS, SLIDER_MS } from '../core/opts.js';
import StatusRefresher, { DEVICE_CHANGE_BLANK, DEVICE_CHANGE_PAUSED, statusIcon,
  showStatusIcon, statusScopeAttribute } from '../core/status.js';
import { ledHostRows, ledHostReadings, ledStatesTogether, ledStateInSync, ledEffectMark,
  ledsShowColor, LED_EFFECT_PLAYING, LED_EFFECT_PAUSED, LED_STATE_UNKNOWN,
  LED_HOSTS_ROUTE, LED_HOSTS_STATUS_COMMAND, ledPowerRows,
  ledEffectIndicator } from '../core/leds.js';
import { removeDropdowns } from '../core/dropdowns.js';
import { openDeviceMenu, menuErrorRow } from '../core/devicemenus.js';

//// the group ////

// the Picker's colour prompt, loaded by its first use; main.js loads it ahead once the
// server page is idle (SERVER_PRELOADS)
export const loadColorPrompt = onDemandModule(
  () => import('../core/colorprompt.js'), 'the colour picker');

// What the group's buttons take from the page: openTextScroll, which opens the LED text
// scroller (the Effects menu's TextScroll row; txtscroll.js builds on this module, so it
// cannot be imported here), offerPixelsWindow, true on the server page, which reaches
// every LED host through the server's API (the Controls menu's More... row), and
// onColorSent, called as the Picker sends each colour, which has the Pixels' status read
// again soon.
let pixelsPage = { openTextScroll: null, offerPixelsWindow: false, onColorSent: null };

// Hands the group what it takes from the page, once, as the page starts (main.js):
// setPixelsPage({ openTextScroll, offerPixelsWindow: true, onColorSent: refreshPixelsStatus })
export function setPixelsPage({ openTextScroll, offerPixelsWindow, onColorSent }) {
  pixelsPage = {
    openTextScroll: openTextScroll,
    offerPixelsWindow: offerPixelsWindow,
    onColorSent: onColorSent
  };
}

// The Pixels group, drawn into the main grid by main.js; a status scope of its own, so
// the Pixels' status paints its buttons' status icons alone (PixelsStateManager).
// The buttons show what every LED host's pixels show: Picker a green dot while any shows
// a colour, Controls a dot black while every host is off and red when a host cannot be
// read, Effects a play while any runs an effect and a green dot while any shows a paused
// one. The Controls' and the Effects' menus are drawn as they open, from what the hosts
// do then.
export function pixelsGroupTemplate() {
  return `<fieldset class="btn-group" ${statusScopeAttribute(PIXELS_STATUS_SCOPE)}>
      <div class="btn-group-label"><i class="fad fa-stars"></i><span>Pixels</span></div>
      ${gridButtonTemplate({
        buttonId: 'btn-ledcolorprompt',
        icon: 'fad fa-palette',
        label: 'Picker',
        statusIds: [PIXELS_STATUS_IDS.color],
        statusKind: 'marker'
      })}
      ${dropdownButtonTemplate({
        buttonId: 'btn-power-fc_leds',
        icon: 'fad fa-stars',
        label: 'Controls',
        textId: 'fc_leds-text',
        spinnerId: 'fc_leds-spinner',
        menuId: 'fc_leds-menu',
        statusIds: [PIXELS_STATUS_IDS.lit]
      })}
      ${dropdownButtonTemplate({
        buttonId: 'btn-ledeffectmenu',
        icon: 'fad fa-film',
        label: 'Effects',
        textId: 'ledeffectmenu-text',
        spinnerId: 'ledeffectmenu-spinner',
        menuId: 'ledeffectmenu',
        menuClass: 'dd-button',
        statusIds: [PIXELS_STATUS_IDS.effects],
        statusKind: 'playback'
      })}
    </fieldset>`;
}
registerListeners({
  'btn-ledeffectmenu':  () => showLedEffectMenu({
    openTextScroll: pixelsPage.openTextScroll
  }),
  'btn-ledcolorprompt': () => openPixelColors(),
  'btn-power-fc_leds':  () => showPixelsControlMenu({
    offerPixelsWindow: pixelsPage.offerPixelsWindow
  })
});

// the Picker button: the colour prompt for the LED pixels; each colour sent has the
// Pixels' status read again soon
async function openPixelColors() {
  const colorPromptModule = await loadColorPrompt();
  if (colorPromptModule) {
    colorPromptModule.openColorPrompt('leds', 'color', 'set pixels color',
      pixelsPage.onColorSent);
  }
}

//// what the Pixels send ////

// The Pixels sliders, in the Controls menu and in the Pixels window: their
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

//// what the LED hosts do ////

// What every LED host's pixels do, from the LED hosts' status as the API answered it
// (ledHostReadings() in leds.js), or null for an answer that holds no host list.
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

//// the Effects menu ////

// the Pixels' Effects menu's id
const LED_EFFECT_MENU = 'ledeffectmenu';
// the effect of LED_EFFECTS that has the server pick one, which no host names as its
// own, and the icon after its label
const LED_SHUFFLE_EFFECT = 'shuffle';
const LED_SHUFFLE_ICON = 'fad fa-random';
// the effect of LED_EFFECTS whose row opens the text scroller
const LED_TEXT_SCROLL_EFFECT = 'textscroll';

// One row of the Effects menu: a pick plays the effect on every LED host (sendLeds()).
// TextScroll's row opens the scroller instead (openTextScroll, the page's function),
// so it is left out of the status refresh (the scroller's Send plays it), and Shuffle's
// carries its icon. rowIndicator is the row's indicator type, or null for none.
// ledEffectRow('maze', 'Maze', PLAYING_INDICATOR, openTextScroll)
function ledEffectRow(effectCommand, effectName, rowIndicator, openTextScroll) {
  const row = {
    kind: 'item',
    label: effectName,
    onPick: () => sendLeds(effectCommand)
  };
  if (rowIndicator !== null) {
    row.indicator = rowIndicator;
  }
  if (effectCommand === LED_SHUFFLE_EFFECT) {
    row.endIcon = LED_SHUFFLE_ICON;
  }
  if (effectCommand === LED_TEXT_SCROLL_EFFECT) {
    row.noStatusRefresh = true;
    row.onPick = () => openTextScroll();
  }
  return row;
}

// The Effects menu's rows, one per effect in LED_EFFECTS (opts.js), each with its
// indicator from the state the hosts share (ledEffectIndicator()), as the bedroom's
// Ambient menu marks its effects: a green play on the one running, a green dot on
// one paused, a black dot on every other. With no shared state (null) no row has an
// indicator, and Shuffle never has one, as it is no effect of its own.
function ledEffectMenuRows(syncedState, openTextScroll) {
  const rows = [];
  LED_EFFECTS.forEach(([effectCommand, effectName]) => {
    let rowIndicator = null;
    if (syncedState !== null && effectCommand !== LED_SHUFFLE_EFFECT) {
      rowIndicator = ledEffectIndicator(syncedState, effectCommand);
    }
    rows.push(ledEffectRow(effectCommand, effectName, rowIndicator, openTextScroll));
  });
  return rows;
}

// The Pixels group's Effects menu: one row per effect in LED_EFFECTS, which plays it,
// or opens the scroller for TextScroll (ledEffectRow()). One request reads what
// every LED host's pixels do (the LED hosts' status), and the rows are marked from it
// while the hosts are in sync. openTextScroll is the page's function that opens the
// LED text scroller (txtscroll.js):
// showLedEffectMenu({ openTextScroll: openTextScroll })
export function showLedEffectMenu({ openTextScroll }) {
  openDeviceMenu({
    menu: LED_EFFECT_MENU,
    target: LED_HOSTS_ROUTE,
    cmd: LED_HOSTS_STATUS_COMMAND,
    build: (reply) => {
      const syncedState = pixelsStateInSync(reply);
      return ledEffectMenuRows(syncedState, openTextScroll);
    }
  });
}

//// the Controls menu ////

// The Pixels' Controls menu: its id's name, what a pick of its Off and of its Pause row
// does (ledPowerRows()), a command to every LED host, so that a host that did not take
// it is reported (sendLeds()), and its last row's label and icon
const PIXELS_CONTROL_MENU = 'fc_leds';
const PIXELS_POWER_PICKS = {
  off: () => sendLeds('stop'),
  pause: () => sendLeds('pause')
};
const PIXELS_MORE_LABEL = 'More...';
const PIXELS_MORE_ICON = 'fad fa-cog';

// One slider row of the Controls menu, at a level: its thumb carries the slider's own
// icons, its level goes to the slider's LED route, and it is left out of the status
// refresh, as no brightness or speed turns the pixels on or off (a brightness of 0 is
// the pixels' least light).
// pixelsSliderRow(PIXELS_SLIDERS.speed, 255)
function pixelsSliderRow(pixelsSlider, level) {
  return {
    kind: 'slider',
    level: level,
    icons: pixelsSlider.icons,
    noStatusRefresh: true,
    send: {
      route: LED_ROUTE,
      command: pixelsSlider.command
    }
  };
}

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
    const unknownRows = ledPowerRows(LED_STATE_UNKNOWN, PIXELS_POWER_PICKS);
    return [menuErrorRow(), ...unknownRows];
  }
  const ledStates = answeredHosts.map(host => host.state);
  failedHosts.forEach(() => ledStates.push(LED_STATE_UNKNOWN));
  const rows = ledPowerRows(ledStatesTogether(ledStates), PIXELS_POWER_PICKS);
  const firstHost = answeredHosts[0];
  const brightnessLevel = firstHost.state.level;
  rows.push(pixelsSliderRow(PIXELS_SLIDERS.brightness, brightnessLevel));
  if (firstHost.speed !== null) {
    rows.push(pixelsSliderRow(PIXELS_SLIDERS.speed, firstHost.speed));
  }
  return rows;
}

// The Controls menu's More... row, which opens the Pixels window (openPixelsWindow())
// and so is left out of the status refresh.
function pixelsMoreRow() {
  return {
    kind: 'item',
    label: PIXELS_MORE_LABEL,
    endIcon: PIXELS_MORE_ICON,
    noStatusRefresh: true,
    onPick: () => openPixelsWindow()
  };
}

// The Pixels group's Controls menu, drawn from one request, the LED hosts' status: Off
// while any host's pixels are on and Pause while any runs an effect, as the bedroom's
// Ambient menu offers them, the brightness slider and under it the speed slider, and
// More..., which opens the Pixels window. offerPixelsWindow is true on the page that
// has that window (the server's, which reaches every LED host through its API) and
// false on a page without it (a LED Pi's), which leaves More... off. More... is there
// even when no host answered: the Pixels window shows which are down.
// showPixelsControlMenu({ offerPixelsWindow: true })
export function showPixelsControlMenu({ offerPixelsWindow }) {
  openDeviceMenu({
    menu: `${PIXELS_CONTROL_MENU}-menu`,
    spinner: PIXELS_CONTROL_MENU,
    target: LED_HOSTS_ROUTE,
    cmd: LED_HOSTS_STATUS_COMMAND,
    build: (reply) => {
      const rows = pixelsControlRows(pixelsReadings(reply));
      if (offerPixelsWindow === true) {
        rows.push(pixelsMoreRow());
      }
      return rows;
    }
  });
}

//// the buttons' status icons ////

// The Pixels buttons' status icons (server + LED Pi): what the pixels of every LED
// host show, on the Pixels group's three buttons:
//   Controls  a black dot while every host is off, nothing while any host is on
//             (the Effects' and the Picker's icons say what it shows), and a red
//             dot when any host's status cannot be read
//   Effects   a green play while any host runs an effect, a green dot while none
//             does and any shows a paused effect, and nothing otherwise
//   Picker    a green dot while any host shows a colour, and nothing otherwise
// A host that shows something is lit whatever its brightness, as pixelserver's
// brightness never reaches dark, so the icons go by what each host shows alone.
// One request, /api/leds/hosts/status, answers a row per LED host with its LED state
// (nodeapi/ledstatus.js; a Pi answers itself as the one host), read by the rules the
// bedroom's Ambient menu and the Pixels' own menus mark their rows by
// (core/leds.js). The reading, its timing, its retries and its failure reports
// are the shared status refresher's (core/status.js), as the room's status
// is, so the two are read side by side and neither waits for the other.
// new PixelsStateManager(); showStatus() reads and re-arms, hideStatus() stops,
// refreshSoon() reads again shortly after a pick that changes the pixels, destroy()
// ends the instance.

// The Pixels' status scope: the Pixels group and the text scroller are drawn with it
// (statusScopeAttribute()), so this status paints the Pixels buttons' icons alone and a
// pick in either has it read again.
export const PIXELS_STATUS_SCOPE = 'pixels';

// The devices of the Pixels' status, each the id of the status icon one button shows
// (the statusIds of its template, pixelsGroupTemplate()): Controls, Effects and Picker
export const PIXELS_STATUS_IDS = {
  lit: 'pixels-lit',
  effects: 'pixels-effects',
  color: 'pixels-color'
};

// what is read, for a failure's report
const PIXELS_STATUS_NAME = 'the pixels status';
// what the devices are called in a failure's report, when no host's name says more
const PIXELS_NAME = 'Pixels';
// the row standing in for the hosts when the API's answer holds no host list
const PIXELS_NO_HOST_LIST = {
  name: PIXELS_NAME,
  value: 'the API answered no list of LED hosts',
  unanswered: false
};
// a device's value while its status is on or off
const PIXELS_VALUE_ON = '1';
const PIXELS_VALUE_OFF = '0';

// A device's value from whether it is on: deviceValue(true) -> '1'
function deviceValue(isOn) {
  if (isOn === true) {
    return PIXELS_VALUE_ON;
  }
  return PIXELS_VALUE_OFF;
}

// The Controls button's device: on while any host's pixels are lit, off while none are,
// and an error when any host gave no LED state. While it is on its change is blank,
// so its icon draws no dot: the Effects' and the Picker's icons already show what
// the lit pixels show, an effect running or paused, or a colour. The error is named
// by the hosts that failed, so the report says which, and counts as unanswered (read
// again before it is shown) when none of them answered.
// litDevice([{ lit: true, shown: 'maze', … }], [])
//   -> { id: 'pixels-lit', name: 'Pixels', value: '1', status: true, unanswered: false, change: 'blank' }
// litDevice([{ lit: false, shown: '0', … }], []) -> off, with change: null
// litDevice([], [{ name: 'Kitchen', value: 'No answer from Kitchen', unanswered: true }])
//   -> { id: 'pixels-lit', name: 'Kitchen', value: 'No answer from Kitchen', status: null, unanswered: true }
function litDevice(ledStates, failedHosts) {
  if (failedHosts.length > 0) {
    const hostNames = failedHosts.map(hostRow => hostRow.name);
    const hostReasons = failedHosts.map(hostRow => String(hostRow.value));
    const noneAnswered = failedHosts.every(hostRow => hostRow.unanswered === true);
    return {
      id: PIXELS_STATUS_IDS.lit,
      name: hostNames.join(', '),
      value: hostReasons.join('; '),
      status: null,
      unanswered: noneAnswered
    };
  }
  const anyLit = ledStates.some(state => state.lit);
  let litChange = null;
  if (anyLit) {
    litChange = DEVICE_CHANGE_BLANK;
  }
  return {
    id: PIXELS_STATUS_IDS.lit,
    name: PIXELS_NAME,
    value: deviceValue(anyLit),
    status: anyLit,
    unanswered: false,
    change: litChange
  };
}

// The Effects button's device: on while any host shows an effect, running or paused,
// otherwise off. While none runs, the ones shown being paused, its change is paused,
// so its icon draws the green dot in the play's place.
// effectsDevice([{ lit: true, shown: 'maze', running: true, … }])
//   -> { id: 'pixels-effects', name: 'Pixels', value: '1', status: true, unanswered: false, change: null }
// effectsDevice([{ lit: true, shown: 'maze', running: false, … }]) -> the same with change: 'paused'
function effectsDevice(ledStates) {
  const anyPlaying = ledStates.some(state => ledEffectMark(state) === LED_EFFECT_PLAYING);
  const anyPaused = ledStates.some(state => ledEffectMark(state) === LED_EFFECT_PAUSED);
  const anyEffect = anyPlaying || anyPaused;
  let effectsChange = null;
  if (anyPaused && !anyPlaying) {
    effectsChange = DEVICE_CHANGE_PAUSED;
  }
  return {
    id: PIXELS_STATUS_IDS.effects,
    name: PIXELS_NAME,
    value: deviceValue(anyEffect),
    status: anyEffect,
    unanswered: false,
    change: effectsChange
  };
}

// The Picker button's device: on while any host shows a colour.
function colorDevice(ledStates) {
  const anyColor = ledStates.some(state => ledsShowColor(state));
  return {
    id: PIXELS_STATUS_IDS.color,
    name: PIXELS_NAME,
    value: deviceValue(anyColor),
    status: anyColor,
    unanswered: false
  };
}

// The three buttons' devices from the hosts' rows, as the status refresher paints them
// (showDevices()), the rows told apart by ledHostReadings(). Only the Controls device
// shows a host that failed; the other two go by the hosts that answered.
// pixelsDevices([{ name: 'LEDwall', value: '1~128~maze~1', unanswered: false }])
//   -> [the lit device on, the effects device on, the colour device off]
function pixelsDevices(hostRows) {
  const { answeredHosts, failedHosts } = ledHostReadings(hostRows);
  const ledStates = answeredHosts.map(host => host.state);
  return [
    litDevice(ledStates, failedHosts),
    effectsDevice(ledStates),
    colorDevice(ledStates)
  ];
}

export class PixelsStateManager extends StatusRefresher {

  constructor() {
    super(PIXELS_STATUS_SCOPE);
  }

  // Reads every host's LED state with one request (the LED hosts' status,
  // core/leds.js) and answers the reply, or null when the request failed.
  async readStatus(quietRequest) {
    return await sendCmd(LED_HOSTS_ROUTE, LED_HOSTS_STATUS_COMMAND, '', { quiet: quietRequest });
  }

  // Shows a reply on the three buttons' icons; one with no host list is shown as a
  // failed host of its own.
  showReading(reply) {
    let hostRows = ledHostRows(reply);
    if (hostRows === null) {
      hostRows = [PIXELS_NO_HOST_LIST];
    }
    this.showDevices(PIXELS_STATUS_NAME, pixelsDevices(hostRows));
  }

  // The read itself failed (sendCmd() has reported it): the Controls icon turns red, as
  // it does for a host that cannot be read, and the other two show nothing.
  showReadFailure() {
    this.showIconState(PIXELS_STATUS_IDS.lit, 'error');
    this.showIconState(PIXELS_STATUS_IDS.effects, 'off');
    this.showIconState(PIXELS_STATUS_IDS.color, 'off');
  }

  // paints one device's icon, if it is on the page: showIconState('pixels-lit', 'error')
  showIconState(statusId, iconState) {
    const icon = statusIcon(statusId);
    if (icon) {
      showStatusIcon(icon, iconState);
    }
  }
}

//// the Pixels window ////

// The Pixels window (server page only): one box per LED host the API lists,
// with its name, status line, page link, and its brightness and speed sliders. Every
// host is asked at once, so one that is off shows "Not available" without holding up the
// rest. State is on App.pixelsWindow while open.

// The LED hosts, from the API's opts.json, the list every LED command goes to, and
// their routes (nodeapi/ledparser.js):
//   /api/leds/hosts -> [{ url: 'http://192.168.1.12:80', name: 'LEDwall' }]
const PIXELS_ROUTE = 'leds';
const PIXELS_LIST_CMD = 'hosts';
// effect -> its name in the Effects menu: 'maze' => 'Maze'
const PIXELS_EFFECT_NAMES = new Map(LED_EFFECTS);

// One host's routes, below /api/leds/hosts/<name>/:
//   status -> { effect: "maze", state: "active", color: null, brightness: 128, speed: 255 }
//   brightness?value=120 -> "OK", speed?value=64 -> "OK"
// Anything else means the host did not answer. speed is null from a Pi deployed before it.
const PIXELS_STATUS_CMD = 'status';
const PIXELS_SET_OK = 'OK';

const PIXELS_PROMPT_ID = 'pixels__prompt';
// the window's title, with the Pixels group's icon
const PIXELS_TITLE = 'Pixels';
const PIXELS_TITLE_ICON = 'fad fa-stars';
const PIXELS_LOADING = 'Loading...';
const PIXELS_NO_LIST = 'Could not read the host list';
const PIXELS_NO_HOSTS = 'No LED hosts listed';
const PIXELS_UNAVAILABLE = 'Not available';

// A status line for each state: after an effect's name, or after a colour dot.
const PIXELS_STATE_TEXT = {
  active: 'is active',
  paused: 'is paused',
  color: 'is set'
};
// the state line for 'off', and for anything else
const PIXELS_NOT_ACTIVE = 'Not active';
// an effect missing from the effects file
const PIXELS_EFFECT_FALLBACK = 'Effect';
const PIXELS_LINK_ICON = 'fad fa-external-link-alt';
// the window's two buttons (widened in pixelsctrl.css)
const PIXELS_BUTTON_CLASS = 'button_left_txtwin';

// a host's box while its status is read, and once it did not answer
const PIXELS_LOADING_CLASS = 'is-loading';
const PIXELS_DOWN_CLASS = 'is-down';
const PIXELS_MESSAGE_ERROR_CLASS = 'pixels__message--error';
// the Refresh button's label and the spinner standing in for its icon while the hosts
// are asked
const PIXELS_REFRESH = spinnerIds('pixels__refresh');
// how long a slider takes to move to a level read on Refresh
const PIXELS_SLIDE_MS = 300;

// the brightness and the speed every host counts in
const PIXELS_LEVEL_MIN = 0;
const PIXELS_LEVEL_MAX = 255;
const PIXELS_LEVEL_STEP = 1;

// Each host's sliders, in box order: the status field it shows, the host's route that
// sets it (<setCommand>?value=<level>), and where it rests while the host gives no level. Labels and
// thumb icons are the Controls menu's (PIXELS_SLIDERS).
const PIXELS_LEVELS = [
  {
    key: 'brightness',
    setCommand: 'brightness',
    noLevel: PIXELS_LEVEL_MIN,
    slider: PIXELS_SLIDERS.brightness
  },
  {
    key: 'speed',
    setCommand: 'speed',
    noLevel: PIXELS_SPEED_REAL,
    slider: PIXELS_SLIDERS.speed
  }
];

// One host's route: pixelsHostRoute('LEDwall') -> 'leds/hosts/LEDwall'
function pixelsHostRoute(hostName) {
  return `${PIXELS_ROUTE}/${PIXELS_LIST_CMD}/${encodeURIComponent(hostName)}`;
}

// Opens the window and asks every host for its status.
export function openPixelsWindow() {
  if (App.pixelsWindow) {
    return;
  }
  removeDropdowns();
  const promptElement = promptWindow(PIXELS_PROMPT_ID, `
    ${windowTitleTemplate({ icon: PIXELS_TITLE_ICON, text: PIXELS_TITLE })}
    <div class="pixels__hosts scroll-bar-style" id="pixels__hosts"></div>
    <div class="popup-actions settings-actions pixels__actions">
      ${closeButtonTemplate({
        buttonId: 'pixels__btn-close',
        onClose: () => closePixelsWindow(),
        buttonClass: PIXELS_BUTTON_CLASS
      })}
      ${gridButtonTemplate({
        buttonId: 'pixels__btn-refresh',
        icon: 'fad fa-sync-alt',
        ...PIXELS_REFRESH,
        iconSpinner: true,
        buttonClass: PIXELS_BUTTON_CLASS
      })}
    </div>
  `, SETTINGS_WINDOW_CLASS);
  const pixelsWindow = {
    win: promptElement,
    hostList: document.getElementById('pixels__hosts'),
    refreshText: document.getElementById(PIXELS_REFRESH.textId),
    refreshSpinner: document.getElementById(PIXELS_REFRESH.spinnerId),
    // per host, in file order: its name, box, state line and slider
    hosts: [],
    // bumped per load, so an older host list cannot draw over a newer one
    loadSeq: 0,
    // one throttle serves every slider, as only one can be dragged at a time
    sendLevel: requestThrottle((hostName, setCommand, level) => {
      sendCmd(pixelsHostRoute(hostName), setCommand, level);
    }, SLIDER_MS),
    // set on close; a late reply is dropped
    closed: false
  };
  App.pixelsWindow = pixelsWindow;
  onButtons(promptElement, (button) => {
    switch (button.id) {
      case 'pixels__btn-refresh':
        pixelsLoadHosts(pixelsWindow);
        break;
    }
  });
  pixelsLoadHosts(pixelsWindow);
}

// Takes the window down, with any level waiting to go and slider still moving.
export function closePixelsWindow() {
  const pixelsWindow = App.pixelsWindow;
  if (!pixelsWindow) {
    return;
  }
  App.pixelsWindow = null;
  pixelsWindow.closed = true;
  pixelsClearHosts(pixelsWindow);
  pixelsWindow.win.remove();
}

// the Refresh button's spinner in its icon's place while the hosts are asked, or the icon
function pixelsShowRefreshing(pixelsWindow, refreshing) {
  showSpinner(pixelsWindow.refreshText, pixelsWindow.refreshSpinner, refreshing);
}

// Reads the host list, draws a box per host, then asks every host at once;
// each box fills in as its answer lands, with the Refresh spinner turning until the last.
// While the list is unchanged the boxes stay, sliders moving to the new level.
async function pixelsLoadHosts(pixelsWindow) {
  pixelsWindow.loadSeq += 1;
  const sequence = pixelsWindow.loadSeq;
  if (pixelsWindow.hosts.length === 0) {
    pixelsShowMessage(pixelsWindow, PIXELS_LOADING, false);
  }
  pixelsShowRefreshing(pixelsWindow, true);
  const hostList = await sendCmd(PIXELS_ROUTE, PIXELS_LIST_CMD);
  if (pixelsWindow.closed === true || sequence !== pixelsWindow.loadSeq) {
    return;
  }
  let hosts = [];
  let listError = '';
  if (!Array.isArray(hostList)) {
    listError = PIXELS_NO_LIST;
  } else {
    hosts = hostList;
    if (hosts.length === 0) {
      listError = PIXELS_NO_HOSTS;
    }
  }
  if (listError !== '') {
    pixelsClearHosts(pixelsWindow);
    pixelsShowMessage(pixelsWindow, listError, true);
    pixelsShowRefreshing(pixelsWindow, false);
    return;
  }
  if (!pixelsSameHosts(pixelsWindow.hosts, hosts)) {
    pixelsClearHosts(pixelsWindow);
    pixelsWindow.hostList.textContent = '';
    hosts.forEach((host, hostIndex) => {
      const hostControls = pixelsHostBox(pixelsWindow, host, hostIndex);
      pixelsWindow.hosts.push(hostControls);
      pixelsWindow.hostList.appendChild(hostControls.box);
    });
  }
  const statusReads = pixelsWindow.hosts.map(hostControls => {
    return pixelsReadStatus(pixelsWindow, hostControls);
  });
  await Promise.all(statusReads);
  // a newer Refresh owns the spinner from here
  if (pixelsWindow.closed === true || sequence !== pixelsWindow.loadSeq) {
    return;
  }
  pixelsShowRefreshing(pixelsWindow, false);
}

// are these the hosts the boxes on screen were drawn for, in order?
function pixelsSameHosts(hostControlsList, hosts) {
  if (hostControlsList.length !== hosts.length) {
    return false;
  }
  return hosts.every((host, hostIndex) => {
    const hostControls = hostControlsList[hostIndex];
    return hostControls.name === host.name && hostControls.url === host.url;
  });
}

// Lets go of the boxes about to leave the screen: a waiting level, a moving slider.
function pixelsClearHosts(pixelsWindow) {
  pixelsWindow.sendLevel.cancel();
  pixelsWindow.hosts.forEach(hostControls => {
    hostControls.levels.forEach(levelControls => pixelsStopSlide(levelControls));
  });
  pixelsWindow.hosts = [];
}

// one line of text in place of the boxes: Loading..., or what went wrong
function pixelsShowMessage(pixelsWindow, text, isError) {
  const message = makeElement('div', 'pixels__message');
  message.classList.toggle(PIXELS_MESSAGE_ERROR_CLASS, isError === true);
  message.textContent = text;
  pixelsWindow.hostList.textContent = '';
  pixelsWindow.hostList.appendChild(message);
}

// One host's box: name over state line and page link, above a slider per level
// (brightness, speed), greyed until its status is read. Built node by node, as names and
// URLs are file text.
// Answers { name, url, box, stateLine, stateKey, levels, readSeq }, levels holding
// pixelsLevelControls()'s answer for each of PIXELS_LEVELS, in order.
function pixelsHostBox(pixelsWindow, host, hostIndex) {
  const box = makeElement('div', 'settings-box pixels__host');
  box.id = `pixels__host-${hostIndex}`;
  box.classList.add(PIXELS_LOADING_CLASS);
  const head = makeElement('div', 'settings-box__head pixels__host-head');
  const nameColumn = makeElement('div', 'pixels__name');
  const label = makeElement('span', 'pixels__label');
  label.textContent = host.name;
  const stateLine = makeElement('span', 'pixels__state');
  stateLine.textContent = PIXELS_LOADING;
  nameColumn.append(label, stateLine);
  const link = makeElement('a', 'pixels__link');
  link.href = host.url;
  link.title = host.name;
  link.appendChild(makeElement('i', PIXELS_LINK_ICON));
  // shown in the link's place once the host has not answered
  const status = makeElement('span', 'pixels__status');
  status.textContent = PIXELS_UNAVAILABLE;
  head.append(nameColumn, link, status);
  box.appendChild(head);
  const hostControls = {
    name: host.name,
    url: host.url,
    box: box,
    stateLine: stateLine,
    // what the state line shows, so an unchanged status is not redrawn
    stateKey: '',
    levels: [],
    // bumped per status read: only the newest answer shows
    readSeq: 0
  };
  PIXELS_LEVELS.forEach(level => {
    const levelControls = pixelsLevelControls(pixelsWindow, hostControls, level);
    hostControls.levels.push(levelControls);
    box.appendChild(levelControls.item);
  });
  return hostControls;
}

// One level's part of a host's box: its slider, its thumb showing the level's icons in
// place of a label (the label kept for screen readers), sending while dragged and once
// more on release.
// Answers { level, item, slider, slideFrame, dragging, saveSeq }.
function pixelsLevelControls(pixelsWindow, hostControls, level) {
  const item = makeElement('div', 'pixels__level');
  const iconSlider = makeIconSlider({
    icons: level.slider.icons,
    min: PIXELS_LEVEL_MIN,
    max: PIXELS_LEVEL_MAX,
    step: PIXELS_LEVEL_STEP,
    value: level.noLevel,
    trackClass: 'pixels__slider'
  });
  const slider = iconSlider.slider;
  slider.disabled = true;
  slider.setAttribute('aria-label', level.slider.label);
  item.appendChild(iconSlider.container);
  const levelControls = {
    level: level,
    item: item,
    slider: slider,
    // the animation frame of a moving slider, or null
    slideFrame: null,
    // while held, a level read leaves the slider be
    dragging: false,
    // bumped per release: only the newest answer marks the host
    saveSeq: 0
  };
  // a slider taken hold of stops moving
  slider.addEventListener('pointerdown', () => {
    levelControls.dragging = true;
    pixelsStopSlide(levelControls);
  });
  slider.addEventListener('pointerup', () => {
    levelControls.dragging = false;
  });
  slider.addEventListener('pointercancel', () => {
    levelControls.dragging = false;
  });
  // sends while dragged, and once more on release
  slider.addEventListener('input', () => {
    pixelsWindow.sendLevel(hostControls.name, level.setCommand, slider.value);
  });
  slider.addEventListener('change', () => {
    levelControls.dragging = false;
    pixelsWindow.sendLevel.cancel();
    pixelsSaveLevel(pixelsWindow, hostControls, levelControls, slider.value);
  });
  return levelControls;
}

// Shows a host from its status, its sliders moving to its brightness and speed (or put
// straight there when just shown); a null status shows it as not available. A level the
// host gives none of (the speed, from a Pi deployed before it) rests disabled.
function pixelsShowHost(pixelsWindow, hostControls, status) {
  const isDown = status === null;
  const wasLoading = hostControls.box.classList.contains(PIXELS_LOADING_CLASS);
  const wasDown = hostControls.box.classList.contains(PIXELS_DOWN_CLASS);
  const sliderWasShowing = !wasLoading && !wasDown;
  hostControls.box.classList.remove(PIXELS_LOADING_CLASS);
  hostControls.box.classList.toggle(PIXELS_DOWN_CLASS, isDown);
  if (isDown) {
    hostControls.levels.forEach(levelControls => {
      levelControls.slider.disabled = true;
      pixelsStopSlide(levelControls);
    });
    // so the line is drawn again when the host comes back
    hostControls.stateKey = '';
    return;
  }
  hostControls.levels.forEach(levelControls => {
    const hostLevel = status[levelControls.level.key];
    const hasLevel = Number.isInteger(hostLevel);
    let shownLevel = levelControls.level.noLevel;
    if (hasLevel) {
      shownLevel = hostLevel;
    }
    levelControls.slider.disabled = !hasLevel;
    if (sliderWasShowing) {
      pixelsSlideTo(levelControls, shownLevel);
    } else {
      pixelsStopSlide(levelControls);
      levelControls.slider.value = shownLevel;
    }
  });
  pixelsShowState(pixelsWindow, hostControls, status);
}

// Moves a slider to `level` over PIXELS_SLIDE_MS, easing out; one being held stays. Setting
// the value sends nothing, as only the slider's own events do.
function pixelsSlideTo(levelControls, level) {
  pixelsStopSlide(levelControls);
  if (levelControls.dragging === true) {
    return;
  }
  const slider = levelControls.slider;
  const startLevel = Number(slider.value);
  const levelChange = level - startLevel;
  if (levelChange === 0) {
    return;
  }
  const startTime = performance.now();
  const step = (frameTime) => {
    const elapsedMs = frameTime - startTime;
    let progress = elapsedMs / PIXELS_SLIDE_MS;
    if (progress > 1) {
      progress = 1;
    }
    // ease-out cubic
    const progressLeft = 1 - progress;
    const easedLeft = progressLeft * progressLeft * progressLeft;
    const easedProgress = 1 - easedLeft;
    const levelMoved = levelChange * easedProgress;
    slider.value = Math.round(startLevel + levelMoved);
    if (progress < 1) {
      levelControls.slideFrame = requestAnimationFrame(step);
    } else {
      levelControls.slideFrame = null;
    }
  };
  levelControls.slideFrame = requestAnimationFrame(step);
}

// stops a moving slider where it has got to
function pixelsStopSlide(levelControls) {
  if (levelControls.slideFrame === null) {
    return;
  }
  cancelAnimationFrame(levelControls.slideFrame);
  levelControls.slideFrame = null;
}

// Writes a host's state line when it says something new:
//   { state: 'active', effect: 'maze' } -> "Maze is active"
//   { state: 'color', color: 'FF8800' } -> an orange dot, then "is set"
//   { state: 'off' }                    -> "Not active"
function pixelsShowState(pixelsWindow, hostControls, status) {
  const stateLine = hostControls.stateLine;
  let lineText = PIXELS_NOT_ACTIVE;
  let dotColor = null;
  if (status.state === 'color') {
    lineText = PIXELS_STATE_TEXT.color;
    dotColor = status.color;
  } else if (status.state === 'active' || status.state === 'paused') {
    let effectName = PIXELS_EFFECT_FALLBACK;
    if (status.effect !== null) {
      effectName = PIXELS_EFFECT_NAMES.get(status.effect) || status.effect;
    }
    lineText = `${effectName} ${PIXELS_STATE_TEXT[status.state]}`;
  }
  const stateKey = `${status.state}|${dotColor}|${lineText}`;
  if (stateKey === hostControls.stateKey) {
    return;
  }
  hostControls.stateKey = stateKey;
  stateLine.textContent = '';
  if (status.state === 'color') {
    const colorDot = makeElement('span', 'pixels__color');
    if (dotColor !== null) {
      colorDot.style.backgroundColor = `#${dotColor}`;
    }
    stateLine.append(colorDot, lineText);
  } else {
    stateLine.textContent = lineText;
  }
}

// Asks one host for its status: a status object, or anything else for a host that is down.
async function pixelsReadStatus(pixelsWindow, hostControls) {
  hostControls.readSeq += 1;
  const sequence = hostControls.readSeq;
  const reply = await sendCmd(pixelsHostRoute(hostControls.name), PIXELS_STATUS_CMD);
  // closed, or a later Refresh has asked again
  if (pixelsWindow.closed === true || sequence !== hostControls.readSeq) {
    return;
  }
  const isStatus = reply !== null && typeof reply === 'object';
  if (!isStatus || !Number.isInteger(reply.brightness)) {
    pixelsShowHost(pixelsWindow, hostControls, null);
    return;
  }
  pixelsShowHost(pixelsWindow, hostControls, reply);
}

// Sends the level a slider was let go at; a host that does not take it is marked not
// available, unless a newer release of that slider is on its way.
async function pixelsSaveLevel(pixelsWindow, hostControls, levelControls, level) {
  levelControls.saveSeq += 1;
  const sequence = levelControls.saveSeq;
  const setCommand = levelControls.level.setCommand;
  const reply = await sendCmd(pixelsHostRoute(hostControls.name), setCommand, level);
  if (pixelsWindow.closed === true || sequence !== levelControls.saveSeq) {
    return;
  }
  if (reply !== PIXELS_SET_OK) {
    pixelsShowHost(pixelsWindow, hostControls, null);
  }
}
