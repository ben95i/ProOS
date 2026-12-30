// Automate - LED state: what a set of LEDs that plays effects and shows colours is
// doing, and the marks it earns. The API answers it in one form for the bedroom's
// ambient lights and for each LED host (nodeapi/ledstate.js), lit~level~shown~running,
// so the bedroom's Ambient menu (rooms/bedrm.js) and the Pixels buttons' status icons
// (apps/pixelstatus.js) read it here and mark what it shows by the same rules:
//   an effect running            -> playing (a green play)
//   an effect paused, still lit  -> paused (a green dot)
//   a colour shown, lit          -> the colour picker's mark
// ledState('1~233~bed_leds_au~1')
//   -> { lit: true, level: '233', shown: 'bed_leds_au', running: true }

import { replyFields, isNumeric } from './utils.js';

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
