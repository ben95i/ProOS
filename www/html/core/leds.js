// Automate - LEDs: what a set of LEDs that plays effects and shows colours is doing
// (its LED state), the marks it earns, and the rows every LED menu shares, so every LED
// menu and status icon goes by the same rules and changes in one place.
//
// The API answers the LED state in one form for the bedroom's ambient lights and for
// each LED host (nodeapi/ledstate.js), lit~level~shown~running. The bedroom's Ambient
// menu (apps/bedrm.js), the Pixels' menus and the Pixels buttons' status icons
// (apps/pixels.js) read it here and mark what it shows by the same rules:
//   an effect running            -> playing (a green play)
//   an effect paused, still lit  -> paused (a green dot)
//   a colour shown, lit          -> the colour picker's mark
// ledState('1~233~bed_leds_au~1')
//   -> { lit: true, level: '233', shown: 'bed_leds_au', running: true }
// The Pixels are several sets of LEDs, one per LED host, read together with one
// request (LED_HOSTS_ROUTE): ledHostRows() and ledHostReadings() read its answer,
// ledStatesTogether() says what the hosts do between them, and ledStateInSync()
// whether they all do the same.
// The LED menus (the bedroom's Ambient, the Pixels' Controls and Effects) write their
// Off and Pause rows with ledPowerRows() and mark their effects with
// ledEffectIndicator(), both from an LED state.

import { replyFields, isNumeric, indicator } from './utils.js';
import { PLAYING_INDICATOR } from './dropdowns.js';

//// LED state ////

// a field that is 1 or 0 (lit, running) while it is 1
const LED_FLAG_ON = '1';
// what the shown field holds in place of an effect, for a solid colour and for nothing
const LED_SHOWN_COLOR = 'c';
const LED_SHOWN_NOTHING = '0';

// What ledEffectMark() answers for the effect an LED state shows: running,
// paused with the LEDs still lit, or no effect to mark
export const LED_EFFECT_PLAYING = 'playing';
export const LED_EFFECT_PAUSED = 'paused';
export const LED_EFFECT_NONE = 'none';

// The state a menu is drawn from when the LEDs' own cannot be read: it cannot tell
// what they do, so they count as lit with an effect running (Off and Pause are both
// offered), with no effect named (no row is marked) and no brightness (no slider).
export const LED_STATE_UNKNOWN = {
  lit: true,
  level: null,
  shown: '',
  running: true
};

// The LED hosts' status, what every host's pixels show, on one request
// (nodeapi/ledstatus.js): /api/leds/hosts/status
//   -> { hosts: [{ name: 'LEDwall', value: '1~128~maze~1', speed: 255, unanswered: false },
//                { name: 'Kitchen', value: 'No answer from Kitchen', unanswered: true }] }
export const LED_HOSTS_ROUTE = 'leds/hosts';
export const LED_HOSTS_STATUS_COMMAND = 'status';

// The LED state from the API's answer, or null for an answer that is not one (an
// error's text, a failed request): lit is whether any LED is lit, level the
// brightness 0-255 kept lit or off, shown the effect selected, by the name its LEDs
// know it under (a command, 'bed_leds_au', or an effect's name, 'maze'), or the field
// for a solid colour or for nothing, and running whether that effect is animating
// rather than paused.
// ledState('1~233~bed_leds_au~1')
//   -> { lit: true, level: '233', shown: 'bed_leds_au', running: true }
// ledState('brXmit: invalid command') -> null
export function ledState(reply) {
  const [lit, level, shown, running] = replyFields(reply);
  if (isNumeric(lit) !== true || isNumeric(level) !== true || isNumeric(running) !== true) {
    return null;
  }
  return {
    lit: lit === LED_FLAG_ON,
    level: level,
    shown: shown,
    running: running === LED_FLAG_ON
  };
}

// Are the LEDs on: lit, or an effect running through a dark frame?
export function ledsAreOn(state) {
  return state.lit || state.running;
}

// Does the state name an effect as what the LEDs show, not a colour, nothing, or
// no name at all (a state made up for LEDs that cannot be read)?
function ledsShowEffect(state) {
  const shown = state.shown;
  const namesNoEffect = shown === undefined || shown === '' ||
    shown === LED_SHOWN_COLOR || shown === LED_SHOWN_NOTHING;
  return !namesNoEffect;
}

// The mark the effect shown earns: LED_EFFECT_PLAYING while it runs,
// LED_EFFECT_PAUSED while it is paused with the LEDs still lit, and
// LED_EFFECT_NONE for LEDs that show no effect, or a paused one gone dark.
// ledEffectMark({ lit: true, level: '233', shown: 'maze', running: false }) -> 'paused'
export function ledEffectMark(state) {
  if (!ledsShowEffect(state)) {
    return LED_EFFECT_NONE;
  }
  if (state.running) {
    return LED_EFFECT_PLAYING;
  }
  if (state.lit) {
    return LED_EFFECT_PAUSED;
  }
  return LED_EFFECT_NONE;
}

// Do the LEDs show a colour, lit? The colour picker's mark.
// ledsShowColor({ lit: true, level: '120', shown: 'c', running: false }) -> true
export function ledsShowColor(state) {
  return state.lit && state.shown === LED_SHOWN_COLOR;
}

//// several sets of LEDs: the LED hosts ////

// The host rows of the LED hosts' status as the API answered it, or null for an
// answer that holds no host list (a failed request, an error's text).
// ledHostRows({ hosts: [{ name: 'LEDwall', value: '1~128~maze~1', … }] }) -> [{ name: 'LEDwall', … }]
// ledHostRows(null) -> null
export function ledHostRows(reply) {
  const holdsHostList = reply !== null && typeof reply === 'object' && Array.isArray(reply.hosts);
  if (!holdsHostList) {
    return null;
  }
  return reply.hosts;
}

// The LED hosts' rows told apart: the hosts that gave an LED state, each with its
// state and its speed (0-255, or null from a host that gives none), and the rows of
// the hosts that gave none, as they came.
// ledHostReadings([{ name: 'LEDwall', value: '1~128~maze~1', speed: 255, unanswered: false },
//                  { name: 'Kitchen', value: 'No answer from Kitchen', unanswered: true }])
//   -> { answeredHosts: [{ name: 'LEDwall', state: { lit: true, level: '128', shown: 'maze', running: true }, speed: 255 }],
//        failedHosts: [{ name: 'Kitchen', value: 'No answer from Kitchen', unanswered: true }] }
export function ledHostReadings(hostRows) {
  const answeredHosts = [];
  const failedHosts = [];
  hostRows.forEach(hostRow => {
    const state = ledState(hostRow.value);
    if (state === null) {
      failedHosts.push(hostRow);
      return;
    }
    let speed = null;
    if (Number.isInteger(hostRow.speed)) {
      speed = hostRow.speed;
    }
    answeredHosts.push({
      name: hostRow.name,
      state: state,
      speed: speed
    });
  });
  return {
    answeredHosts: answeredHosts,
    failedHosts: failedHosts
  };
}

// Several sets of LEDs as one, for what is offered for them all at once (Off, Pause):
// lit while any of them is lit and running while any runs an effect, with no
// brightness and no effect named, as each has its own.
// ledStatesTogether([{ lit: true, shown: 'maze', running: true, … }, { lit: false, shown: '0', running: false, … }])
//   -> { lit: true, level: null, shown: '', running: true }
export function ledStatesTogether(states) {
  const anyLit = states.some(state => state.lit);
  const anyRunning = states.some(state => state.running);
  return {
    lit: anyLit,
    level: null,
    shown: '',
    running: anyRunning
  };
}

// The one state that stands for several sets of LEDs while they are in sync: all
// running the same effect, all paused on the same effect, or none showing an effect
// (off, or a colour). Null while they differ, or with no state at all, so nothing is
// marked that only some of them do.
// ledStateInSync([{ lit: true, shown: 'maze', running: true, … }, { lit: true, shown: 'maze', running: true, … }])
//   -> the first state
// ledStateInSync([{ lit: true, shown: 'maze', running: true, … }, { lit: true, shown: 'c', running: false, … }])
//   -> null
export function ledStateInSync(states) {
  if (states.length === 0) {
    return null;
  }
  const firstState = states[0];
  const firstMark = ledEffectMark(firstState);
  const allAlike = states.every(state => {
    const effectMark = ledEffectMark(state);
    if (effectMark !== firstMark) {
      return false;
    }
    if (effectMark === LED_EFFECT_NONE) {
      return true;
    }
    return state.shown === firstState.shown;
  });
  if (!allAlike) {
    return null;
  }
  return firstState;
}

//// the rows every LED menu shares ////

// The indicator of the effect an LED state shows, by its mark (ledEffectMark()): a
// green play while it runs, a green dot while it is paused with the LEDs still lit
const LED_EFFECT_INDICATORS = {
  [LED_EFFECT_PLAYING]: PLAYING_INDICATOR,
  [LED_EFFECT_PAUSED]: indicator(true)
};

// the icons after the labels of the Off and Pause rows
const LED_OFF_ICON = 'fad fa-toggle-off';
const LED_PAUSE_ICON = 'fad fa-pause';

// The Off and Pause rows every LED menu opens with (the bedroom's Ambient, the Pixels'
// Controls), from an LED state: Off only while the LEDs are on (lit, or an effect
// running through a dark frame) and Pause only while an effect is running.
// picks holds what a pick of each row does, a function each.
// ledPowerRows(state, {
//   off: () => sendCmd('bedrm/bed', 'bed_leds_off'),
//   pause: () => sendCmd('bedrm/bed', 'bed_leds_pause')
// })
export function ledPowerRows(state, picks) {
  const rows = [];
  if (ledsAreOn(state)) {
    rows.push({
      kind: 'item',
      label: 'Off',
      endIcon: LED_OFF_ICON,
      onPick: picks.off
    });
  }
  if (state.running) {
    rows.push({
      kind: 'item',
      label: 'Pause',
      endIcon: LED_PAUSE_ICON,
      onPick: picks.pause
    });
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
