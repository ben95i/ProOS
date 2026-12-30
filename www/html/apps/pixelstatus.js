// Automate - the Pixels buttons' status icons (server + LED Pi): what the pixels of
// every LED host show, on the Pixels group's three buttons:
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
// (core/ledstate.js). The reading, its timing, its retries and its failure reports
// are the shared status refresher's (core/statusrefresh.js), as the room's status
// is, so the two are read side by side and neither waits for the other.
// new PixelsStateManager(); showStatus() reads and re-arms, hideStatus() stops,
// refreshSoon() reads again shortly after a pick that changes the pixels, destroy()
// ends the instance.

import { sendCmd, statusIcon, showStatusIcon } from '../core/utils.js';
import StatusRefresher, { DEVICE_CHANGE_BLANK,
  DEVICE_CHANGE_PAUSED } from '../core/statusrefresh.js';
import { ledHostRows, ledHostReadings, ledEffectMark, ledsShowColor,
  LED_EFFECT_PLAYING, LED_EFFECT_PAUSED, LED_HOSTS_ROUTE,
  LED_HOSTS_STATUS_COMMAND } from '../core/ledstate.js';

// The Pixels' status scope: the Pixels group and the text scroller are drawn with it
// (statusScopeAttribute()), so this status paints the Pixels buttons' icons alone and a
// pick in either has it read again.
export const PIXELS_STATUS_SCOPE = 'pixels';

// The devices of the Pixels' status, each the id of the status icon one button shows
// (the statusIds of its template in main.js): Controls, Effects and Picker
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

export default class PixelsStateManager extends StatusRefresher {

  constructor() {
    super(PIXELS_STATUS_SCOPE);
  }

  // Reads every host's LED state with one request (the LED hosts' status,
  // core/ledstate.js) and answers the reply, or null when the request failed.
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
