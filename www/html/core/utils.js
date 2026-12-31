// Automate - shared utilities: text and number helpers, base64, the small DOM helpers,
// modules loaded on demand and colour maths. The page's timings are in opts.js. What talks
// to the API is in api.js, the saved files in files.js, the buttons and windows in
// buttons.js, and the sliders, swatches, search box and drag re-order in widgets.js.

import { reportError, logError } from './error.js';

//// text ////

// Text from the server as markup that shows it as it is: 'a<b' -> 'a&lt;b'
export function escapeText(text) {
  const replacements = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  return String(text).replace(/[&<>"']/g, character => replacements[character]);
}

// strips line endings; null in, null out
export function cleanString(data) {
  if (data === null || data === undefined) {
    return null;
  }
  return data.replace(/(\r\n|\n|\r)/gm, '');
}

// file text (readFile()'s) -> its non-empty lines, line endings stripped:
// fileRows('a|1\r\n\nb|2\n') -> ['a|1', 'b|2']
export function fileRows(text) {
  return text.split('\n')
    .map(row => cleanString(row))
    .filter(row => row);
}

// 'a-b-c' -> ['a', 'b-c']; only the first delimiter splits
export function splitByDelimiter(str, delimiter = '-') {
  if (!str) return ['', ''];
  const parts = str.split(delimiter);
  const before = parts[0] || '';
  let after = '';
  if (parts.length > 1) {
    after = parts.slice(1).join(delimiter);
  }
  return [before, after];
}

// A device answer's fields, split at every ~, or none when the request failed (null):
// replyFields('180~1~0') -> ['180', '1', '0']; replyFields(null) -> []
export function replyFields(reply) {
  if (typeof reply !== 'string') {
    return [];
  }
  return reply.split('~');
}

// true for a string holding a whole number ("" and " " are not)
export function isNumeric(value) {
  return typeof value === 'string' && value.trim() !== '' &&
    Number.isInteger(Number(value));
}

// A name cut to length, marking that it was cut; one that fits is kept whole:
// boundedText('a very long filename.jpg', 17) -> 'a very long filen...'
export function boundedText(name, limit) {
  const text = String(name);
  if (text.length <= limit) {
    return text;
  }
  return `${text.substring(0, limit)}...`;
}

// An uptime in seconds as its two largest units: 187200 -> '2 d 4 h', 300 -> '5 m'
export function uptimeText(uptimeSeconds) {
  const days = Math.floor(uptimeSeconds / 86400);
  const hours = Math.floor((uptimeSeconds % 86400) / 3600);
  const minutes = Math.floor((uptimeSeconds % 3600) / 60);
  if (days > 0) {
    return `${days} d ${hours} h`;
  }
  if (hours > 0) {
    return `${hours} h ${minutes} m`;
  }
  return `${minutes} m`;
}

// Words a CPU or board name carries that the row has no room for, taken out in order:
// 'Raspberry Pi 4 Model B Rev 1.4' -> 'Pi 4 Model B'
const CPU_NAME_TRIMS = [
  /\((R|TM|tm)\)|®|™/g,
  /\s@.*$/,
  /\bRev\s+\S+$/,
  /\b\d+-Core\b/gi,
  /\b(CPU|Processor)\b/g,
  /^\s*(Intel\s+Core|Intel|AMD|Raspberry)\s+/
];

// A CPU or board name cut to what tells it apart (see CPU_NAME_TRIMS), for the About
// and Status windows: cpuShortName('Intel(R) Core(TM) i7-8700 CPU @ 3.20GHz') -> 'i7-8700'
export function cpuShortName(model) {
  let shortName = model;
  CPU_NAME_TRIMS.forEach(trim => {
    shortName = shortName.replace(trim, ' ');
  });
  shortName = shortName.replace(/\s+/g, ' ').trim();
  if (shortName === '') {
    return model;
  }
  return shortName;
}

// A size in bytes in its largest unit, one decimal past bytes: 1536 -> '1.5 KB',
// 3985729650688 -> '3.6 TB'
export function sizeText(bytes) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value = value / 1024;
    unit += 1;
  }
  let shown = value.toFixed(1);
  if (unit === 0) {
    shown = String(Math.round(value));
  }
  return `${shown} ${units[unit]}`;
}

// A °C reading as whole °F: 47 -> 117
export function fahrenheit(celsius) {
  const scaled = celsius * 9 / 5;
  const shifted = scaled + 32;
  return Math.round(shifted);
}

// A °C reading as text in °F, or '--' when there is none: 47 -> '117 °F'
export function fahrenheitText(celsius) {
  if (celsius === null || celsius === undefined) {
    return '--';
  }
  return `${fahrenheit(celsius)} °F`;
}

// the indicator type of an on / off menu row (dropdowns.js): green on, black off
export function indicator(on) {
  if (on === true) {
    return 'grnind';
  }
  return 'blkind';
}

//// base64 ////

// Text as URL-safe base64 of its UTF-8 bytes, as the API decodes it. Use this for text a
// person typed or a device named: btoa() alone throws on any character past U+00FF (an
// emoji, a curly quote). base64URLSafeEncodeText('Café') -> 'Q2Fmw6k@'
export function base64URLSafeEncodeText(text) {
  const bytes = new TextEncoder().encode(text);
  let binaryText = '';
  bytes.forEach(byte => {
    binaryText += String.fromCharCode(byte);
  });
  return base64URLSafeEncode(binaryText);
}

// binary string -> URL-safe base64
export function base64URLSafeEncode(buffer) {
  return btoa(buffer)
    .replace(/\+/g, '-')  // '+' -> '-'
    .replace(/\//g, '_')  // '/' -> '_'
    .replace(/\=/g, '@'); // '=' -> '@'
}

// URL-safe base64 -> standard alphabet, for a data: URL. Does not decode.
export function base64URLSafeToStandard(data) {
  if (!data) {
    return '';
  }
  return data
    .replace(/-/g, '+')
    .replace(/_/g, '/')
    .replace(/@/g, '=');
}

//// DOM helpers ////

// Tag for DOM markup; strips whitespace between tags, which would render as gaps
// between inline-block elements. html`<div id="${id}"></div>`
export function html(strings, ...values) {
  return strings
    .reduce((out, str, i) => out + str + (i < values.length ? values[i] : ""), "")
    .replace(/>\s+</g, "><")
    .trim();
}

// Sets an element's class only when it differs, and answers whether it did. For a window
// drawn again on every poll: an unchanged element is then not written to, so the browser
// restyles nothing and the window stack's observer is told of nothing.
// setClassName(tile, 'vms__tile is-up') -> false when the tile already had that class
export function setClassName(element, className) {
  if (element.className === className) {
    return false;
  }
  element.className = className;
  return true;
}

// Sets an element's text only when it differs (as setClassName() does its class):
// setText(line, 'Running')
export function setText(element, text) {
  if (element.textContent !== text) {
    element.textContent = text;
  }
}

// new element with its class and, optionally, its markup
export function makeElement(tag, className = '', innerHTML = '') {
  const elem = document.createElement(tag);
  elem.className = className;
  if (innerHTML) {
    elem.innerHTML = innerHTML;
  }
  return elem;
}

// sets the display style of every element carrying a class
export function classDisplay(className, state) {
  const elements = document.getElementsByClassName(className);
  for (let index = 0; index < elements.length; index++) {
    elements[index].style.display = state;
  }
}

// display style of one element by id, when it is on the page
export function setDisplayById(id, state) {
  const elem = document.getElementById(id);
  if (elem) {
    elem.style.display = state;
  }
}

// Opens a URL in a new tab: GoToExtPage('media.home')
export function GoToExtPage(_path) {
  window.open("https://" + _path, "_blank");
}

//// timing ////

// a promise that resolves after ms
export function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

//// modules loaded on demand ////

// A module loaded by its first use, so the page starts on the code every model needs:
// awaited, it answers the module, or null with the failure reported, and the next use
// tries again. See www/CLAUDE.md, *How the page is built*, *On-demand modules*.
// onDemandModule(() => import('../apps/lists.js'), 'the lists window')
export function onDemandModule(importModule, what) {
  let heldModule = null;
  const load = async () => {
    if (heldModule !== null) {
      return heldModule;
    }
    try {
      heldModule = await importModule();
    } catch (error) {
      reportError(`loading ${what}`, error);
      return null;
    }
    return heldModule;
  };
  load.loaded = () => heldModule;
  load.ifLoaded = (functionName) => {
    if (heldModule !== null) {
      heldModule[functionName]();
    }
  };
  load.preload = () => {
    importModule().then((loadedModule) => {
      heldModule = loadedModule;
    }).catch((error) => {
      // the first use tries again and reports it
      logError(`preloading ${what}`, error);
    });
  };
  return load;
}

//// maths ////

// re-maps a number from one range onto another: mapNumber(96, 0, 192, 0, 100)
export function mapNumber(num, inMin, inMax, outMin, outMax) {
  const offsetFromMin = num - inMin;
  const inRange = inMax - inMin;
  const outRange = outMax - outMin;
  return offsetFromMin * outRange / inRange + outMin;
}

//// colour ////

// '#FF8000' -> { red: 255, green: 128, blue: 0 }
export function hexToRgb(hex_in) {
  const hex = hex_in.replace(/^#/, '');
  return {
    red: parseInt(hex.substring(0, 2), 16),
    green: parseInt(hex.substring(2, 4), 16),
    blue: parseInt(hex.substring(4, 6), 16)
  };
}

// (255, 128, 0) -> '#FF8000'
export function rgbToHex(red, green, blue) {
  const redHex = red.toString(16).padStart(2, '0');
  const greenHex = green.toString(16).padStart(2, '0');
  const blueHex = blue.toString(16).padStart(2, '0');
  return `#${redHex}${greenHex}${blueHex}`.toUpperCase();
}

// 'rgb(255, 0, 0)' -> '#FF0000', or null when it does not parse
export function rgbToHexFromStyle(rgbString) {
  const rgbValues = rgbString.match(/\d+/g);
  if (!rgbValues || rgbValues.length < 3) return null;
  const red = parseInt(rgbValues[0]);
  const green = parseInt(rgbValues[1]);
  const blue = parseInt(rgbValues[2]);
  return rgbToHex(red, green, blue);
}

// The hue wheel's six 60 degree faces, each naming how it builds red, green and blue.
const HUE_SEGMENTS = [
  ['chroma', 'ramp', 'zero'],
  ['ramp', 'chroma', 'zero'],
  ['zero', 'chroma', 'ramp'],
  ['zero', 'ramp', 'chroma'],
  ['ramp', 'zero', 'chroma'],
  ['chroma', 'zero', 'ramp']
];

// hue 0-360, saturation and value 0-1 -> { red, green, blue } 0-255
export function hsvToRgb(hue, saturation, value) {
  // wraps into [0, 360), so hue 360 (slider at max) maps back to red
  const wrappedHue = ((hue % 360) + 360) % 360;
  const chroma = value * saturation;
  const hueSegment = wrappedHue / 60;
  const ramp = chroma * (1 - Math.abs((hueSegment % 2) - 1));
  const valueMatch = value - chroma;
  const parts = { chroma: chroma, ramp: ramp, zero: 0 };
  const segment = HUE_SEGMENTS[Math.floor(hueSegment)];
  const redRaw = parts[segment[0]];
  const greenRaw = parts[segment[1]];
  const blueRaw = parts[segment[2]];
  return {
    red: Math.round((redRaw + valueMatch) * 255),
    green: Math.round((greenRaw + valueMatch) * 255),
    blue: Math.round((blueRaw + valueMatch) * 255)
  };
}

// (255, 128, 0) -> { hue: 30, saturation: 1, value: 1 }
export function rgbToHsv(red, green, blue) {
  const redNormalized = red / 255;
  const greenNormalized = green / 255;
  const blueNormalized = blue / 255;
  const maxColorComponent = Math.max(redNormalized, greenNormalized, blueNormalized);
  const minColorComponent = Math.min(redNormalized, greenNormalized, blueNormalized);
  const deltaColor = maxColorComponent - minColorComponent;
  let hue = 0;
  if (deltaColor !== 0) {
    if (maxColorComponent === redNormalized) {
      hue = 60 * (((greenNormalized - blueNormalized) / deltaColor) % 6);
    } else if (maxColorComponent === greenNormalized) {
      hue = 60 * (((blueNormalized - redNormalized) / deltaColor) + 2);
    } else if (maxColorComponent === blueNormalized) {
      hue = 60 * (((redNormalized - greenNormalized) / deltaColor) + 4);
    }
  }
  if (hue < 0) {
    hue = hue + 360;
  }
  let saturation = 0;
  if (maxColorComponent !== 0) {
    saturation = deltaColor / maxColorComponent;
  }
  return { hue: hue, saturation: saturation, value: maxColorComponent };
}
