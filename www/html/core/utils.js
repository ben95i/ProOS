// Automate - shared utilities: API calls, file read / write, DOM helpers, button
// templates and delegated listeners, colour maths, search row, drag re-order, edit lock.

import { HttpError, reportError, reportNotConnected, logError,
  describeCommand } from './error.js';

export const REFRESH_INTERVAL = 10; // seconds, room status refresh
export const TIMEOUT_INTERVAL = 50; // seconds, inactivity before services pause

//// API calls ////

// Only characters that would end a query value or read as an escape are encoded.
const QUERY_UNSAFE = /[%&#+=?\s]/g;

// a query value, encoded
function encodeArg(value) {
  const text = (value === null || value === undefined) ? '' : String(value);
  return text.replace(QUERY_UNSAFE, (ch) =>
    '%' + ch.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0'));
}

// The address of an API route on the device that served the page, from its root, so
// it keeps the page's scheme, host and port. params, when given, become the query in
// their order, each value encoded by encodeArg().
// apiURL('api/read', { file: 'lists' }) -> '/api/read?file=lists'
// apiURL('api/netscan') -> '/api/netscan'
export function apiURL(route, params = null) {
  const routeURL = `/${route}`;
  if (params === null) {
    return routeURL;
  }
  const queryPairs = Object.entries(params).map(([name, value]) => `${name}=${encodeArg(value)}`);
  return `${routeURL}?${queryPairs.join('&')}`;
}

// The address of a command route below /api, for sendCmd(): the route, the command
// as its last path part (none when ''), and the value as ?value=, or an object of
// query values. The API's routes are listed in nodeapi/controller.js and ledparser.js.
// commandURL('livingrm/stereo', 'volup') -> '/api/livingrm/stereo/volup'
// commandURL('livingrm/lamp', 'wl1_dual_set', '120') -> '/api/livingrm/lamp/wl1_dual_set?value=120'
// commandURL('bedrm/relax', 'play', { sound: 'rain' }) -> '/api/bedrm/relax/play?sound=rain'
// commandURL('weather') -> '/api/weather'
export function commandURL(route, command = '', value = '') {
  let routePath = `api/${route}`;
  if (command !== '') {
    routePath = `${routePath}/${encodeURIComponent(command)}`;
  }
  if (value !== null && typeof value === 'object') {
    return apiURL(routePath, value);
  }
  let valueText = '';
  if (value !== null && value !== undefined) {
    valueText = String(value);
  }
  if (valueText === '') {
    return apiURL(routePath);
  }
  return apiURL(routePath, { value: valueText });
}

// Fetches a URL and answers its text; an error status throws HttpError.
export async function fetchAnswer(url) {
  const response = await fetch(url, { method: 'GET' });
  const answerText = await response.text();
  if (!response.ok) {
    throw new HttpError(response.status, answerText);
  }
  return answerText;
}

// Fetches a URL, never from the browser's cache, and answers its parsed JSON; an
// error status throws HttpError. options as fetch()'s (method, headers, body).
// requestJSON(apiURL('vms/status')) -> { updated, guests }
export async function requestJSON(url, options = {}) {
  const requestOptions = Object.assign({ cache: 'no-store' }, options);
  const response = await fetch(url, requestOptions);
  const answerText = await response.text();
  if (!response.ok) {
    throw new HttpError(response.status, answerText);
  }
  return JSON.parse(answerText);
}

// Sends a command to a route (commandURL()) and answers the parsed JSON, or null with
// the failure reported. options.quiet logs it to the console only.
// sendCmd('bedrm/hub', 'brlamp1on'); sendCmd('leds', 'brightness', '120')
export async function sendCmd(route, command = '', value = '', options = {}) {
  const url = commandURL(route, command, value);
  try {
    const answerText = await fetchAnswer(url);
    return JSON.parse(answerText);
  } catch (error) {
    const what = `sending ${describeCommand(route, command, value)}`;
    if (options.quiet === true) {
      logError(what, error);
    } else {
      reportError(what, error);
    }
    return null;
  }
}

// Reads a stream of JSON events, one per line (application/x-ndjson), handing each to
// onEvent as it arrives, until onEvent answers true for the last one. Answers true when
// it did, false when the stream ended first (cut short). An error status throws
// HttpError, a line that is not JSON throws, and aborting through signal throws an
// AbortError, all for the caller to report.
// await readEventStream(apiURL('api/netscan'), controller.signal, scanEvent => scanEvent.type === 'done')
export async function readEventStream(url, signal, onEvent) {
  const response = await fetch(url, { cache: 'no-store', signal: signal });
  if (!response.ok || !response.body) {
    const answerText = await response.text();
    throw new HttpError(response.status, answerText);
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let pending = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) {
      return false;
    }
    pending += decoder.decode(value, { stream: true });
    const lines = pending.split('\n');
    // the last piece is a line still arriving
    pending = lines.pop();
    for (const line of lines) {
      if (line.trim() === '') {
        continue;
      }
      if (onEvent(JSON.parse(line)) === true) {
        return true;
      }
    }
  }
}

//// Pico controllers ////
// A Pico serves one request at a time; errors arrive as text under HTTP 200.

// picoReplyError()'s answers; the offline text is the caller's own
export const PICO_REFUSED = 'Value out of range';
export const PICO_NO_REPLY = 'No reply from server';
export const PICO_CMD_ERROR = 'Command error';

// checked in this order: the first two are both "commonAPIRequest" replies
const PICO_OFFLINE_PREFIX = 'commonAPIRequest exception';
const PICO_REFUSED_PREFIX = 'commonAPIRequest: invalid response';
const PICO_ERROR_PREFIXES = ['commonAPIRequest'];

// True for the API's reply when a device did not answer it (a Pico or a Pi offline):
// isOfflineReply('commonAPIRequest exception: fetch failed') -> true
export function isOfflineReply(reply) {
  const text = String(reply);
  return text.startsWith(PICO_OFFLINE_PREFIX);
}

// '' for a good reply, or a short line saying what went wrong.
// picoReplyError('commonAPIRequest exception: …', 'bthrXmit:', 'Light offline') -> 'Light offline'
export function picoReplyError(reply, xmitPrefix, offlineText) {
  if (reply === null || reply === undefined) {
    return PICO_NO_REPLY;
  }
  const text = String(reply);
  if (isOfflineReply(text)) {
    return offlineText;
  }
  if (text.startsWith(PICO_REFUSED_PREFIX)) {
    return PICO_REFUSED;
  }
  const errorPrefixes = [xmitPrefix].concat(PICO_ERROR_PREFIXES);
  for (const prefix of errorPrefixes) {
    if (text.startsWith(prefix)) {
      return PICO_CMD_ERROR;
    }
  }
  return '';
}

// One queue per Pico, so commands reach it one after another. Answers the send function,
// which takes a command and, for a "_set" command, its value.
// const bthrRequest = picoRequestQueue('bathrm/light'); bthrRequest('bthr-light1_config');
// bthrRequest('bthr-light1_accent_range_set', 150)
export function picoRequestQueue(route) {
  let queue = Promise.resolve();
  return (command, value = '') => {
    const running = queue.then(() => sendCmd(route, command, value));
    queue = running;
    return running;
  };
}

// A reply that should be one number: "71" -> { answer: '71', error: '' }, or
// { answer: '', error } with what went wrong.
export function parsePicoNumber(reply, replyError) {
  const error = replyError(reply);
  if (error !== '') {
    return { answer: '', error: error };
  }
  const answer = cleanString(String(reply));
  if (isNumeric(answer) !== true) {
    return { answer: '', error: PICO_CMD_ERROR };
  }
  return { answer: answer, error: '' };
}

// Reads a Pico's text read-out into win.logBox. A closed window or a newer read
// (win.closed, win.logSeq) drops the reply; scrollToEnd opens on the last line.
export async function readPicoLog(win, request, replyError, command, scrollToEnd) {
  win.logSeq += 1;
  const sequence = win.logSeq;
  const reply = await request(command);
  if (win.closed === true || sequence !== win.logSeq) {
    return;
  }
  const error = replyError(reply);
  if (error !== '') {
    win.logBox.value = error;
    return;
  }
  win.logBox.value = String(reply).replace(/\r\n/g, '\n');
  if (scrollToEnd === true) {
    win.logBox.scrollTop = win.logBox.scrollHeight;
  }
}

//// file transfer ////

// The device's RAM disk folders the page reads and writes: its saved files (and every
// command's output), the default, and its edit locks (FileLock).
export const STORE_FOLDER = 'store';
export const LOCKS_FOLDER = 'locks';

// read / write URL for one file on the device, in store/ unless a folder is given:
// fileURL('read', 'lists') -> '/api/read?file=lists&folder=store'
// fileURL('write', 'lists', LOCKS_FOLDER) -> '/api/write?file=lists&folder=locks'
export function fileURL(action, file, folder = STORE_FOLDER) {
  return apiURL(`api/${action}`, { file: file, folder: folder });
}

// the file a fileURL() names: '…/api/read?file=lists' -> 'lists'
function fileNameOf(url) {
  return new URL(url, location.href).searchParams.get('file');
}

// A request lost on the way (no answer, or the proxy's 502-504) is retried after
// these pauses. An answer from the API stands; every write replaces the whole file.
const FILE_RETRY_MS = [250, 750];
const FILE_RETRY_STATUS = [502, 503, 504];

// Last failed file request for reportFileFailure(): { file, status, text, attempts,
// time }, status null when nothing answered.
const FILE_FAILURE_MAX_AGE_MS = 10000;
let lastFileFailure = null;

// { ok, status, text } once the server answered, or null when it never did. The body
// is read in the same try, so a connection dropped mid-answer counts as lost.
async function fileRequest(url, options) {
  let attempt = 0;
  for (;;) {
    let answer = null;
    try {
      const response = await fetch(url, options);
      answer = {
        ok: response.ok,
        status: response.status,
        text: await response.text()
      };
    } catch (error) {
      answer = null;
    }
    let lost = true;
    if (answer !== null) {
      lost = FILE_RETRY_STATUS.includes(answer.status);
    }
    if (!lost || attempt >= FILE_RETRY_MS.length) {
      if (answer === null || answer.ok !== true) {
        recordFileFailure(fileNameOf(url), answer, attempt);
      }
      return answer;
    }
    await sleep(FILE_RETRY_MS[attempt]);
    attempt += 1;
  }
}

// keeps one failed file request for reportFileFailure()
function recordFileFailure(fileName, answer, attempt) {
  const attempts = attempt - -1;
  let status = null;
  let text = '';
  if (answer !== null) {
    status = answer.status;
    text = answer.text;
  }
  lastFileFailure = {
    file: fileName,
    status: status,
    text: text,
    attempts: attempts,
    time: Date.now()
  };
}

// Reports why a file request just failed: Not connected when nothing answered, or
// an exception with the server's answer. reportFileFailure('saving the bookmarks')
export function reportFileFailure(what) {
  const failure = lastFileFailure;
  let failureAge = Infinity;
  if (failure !== null) {
    failureAge = Date.now() - failure.time;
  }
  if (failureAge > FILE_FAILURE_MAX_AGE_MS) {
    reportNotConnected(what);
    return;
  }
  const doing = `${what} (${failure.file})`;
  if (failure.status === null) {
    let tries = `${failure.attempts} tries`;
    if (failure.attempts === 1) {
      tries = '1 try';
    }
    reportNotConnected(doing, `No answer from ${location.hostname} after ${tries}.`);
    return;
  }
  reportError(doing, new HttpError(failure.status, failure.text));
}

// the file text, or null when the server cannot be reached; folder as fileURL()'s
export async function readFile(file, folder = STORE_FOLDER) {
  const answer = await fileRequest(fileURL('read', file, folder), { method: 'GET' });
  if (answer === null || answer.ok !== true) {
    return null;
  }
  return answer.text;
}

// true only when the server confirms the write; folder as fileURL()'s
export async function writeFile(file, text, folder = STORE_FOLDER) {
  const answer = await fileRequest(fileURL('write', file, folder), {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain' },
    body: text
  });
  return answer !== null && answer.ok === true;
}

// Hands a file to the browser to send as the page goes away, when ordinary requests
// get cancelled. Answers only whether the browser accepted it; folder as fileURL()'s.
export function sendFileBeacon(file, text, folder = STORE_FOLDER) {
  const blob = new Blob([text], { type: 'text/plain' });
  return navigator.sendBeacon(fileURL('write', file, folder), blob) === true;
}

//// text ////

// Text from the server as markup that shows it as it is: 'a<b' -> 'a&lt;b'
export function escapeText(text) {
  const replacements = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  return String(text).replace(/[&<>"']/g, character => replacements[character]);
}

// file text -> one entry per line, with the API's surrounding quotes dropped
export function splitMenuData(data) {
  const start = data.charCodeAt(0) === 34 ? 1 : 0; // 34 is '"'
  const end = data.charCodeAt(data.length - 1) === 34 ? data.length - 1 : data.length;
  return data.slice(start, end).split(/\\n|\n/);
}

// strips line endings; null in, null out
export function cleanString(data) {
  if (data === null || data === undefined) {
    return null;
  }
  return data.replace(/(\r\n|\n|\r)/gm, '');
}

// file text -> its non-empty lines, line endings stripped
export function fileRows(text) {
  return splitMenuData(text)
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
// 'Intel(R) Core(TM) i7-8700 CPU @ 3.20GHz' -> 'i7-8700',
// 'AMD Ryzen 7 5800X 8-Core Processor' -> 'Ryzen 7 5800X',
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

// One dynamic menu row, with an icon's classes before its label when col3 is given:
// menuRow('cmd~livingrm/stereo~usb', 'grnind', 'USB', 'fad fa-computer-speaker')
export function menuRow(col0, col1, col2, col3) {
  if (col3 === undefined || col3 === '') {
    return `${col0}|${col1}|${col2}\n`;
  }
  return `${col0}|${col1}|${col2}|${col3}\n`;
}

// the indicator column for an on / off row
export function indicator(on) {
  if (on === true) {
    return 'grnind';
  }
  return 'blkind';
}

//// base64 ////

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

// removes an element by id
export function removeWindow(id) {
  const win = document.getElementById(id);
  if (win) {
    document.body.removeChild(win);
  }
}

// A prompt window centred on whole pixels, for a window holding sliders (main.css)
export const SNAPPED_WINDOW_CLASS = 'prompt_win prompt_win--snapped';
// a settings window in the bathroom settings' size, also centred on whole pixels
export const SETTINGS_WINDOW_CLASS = `${SNAPPED_WINDOW_CLASS} settings_win`;
// A prompt window whose title and parts stand evenly, one --window-even-gap apart and as
// far from its top and bottom edges (main.css), and the class that trims a line of text in
// it to its capitals and baseline, so the gaps measure to its letters.
export const EVEN_WINDOW_CLASS = 'prompt_win prompt_win--even';
export const TRIMMED_TEXT_CLASS = 'text-trim';

// Draws a centred prompt window: promptWindow('bed__prompt', '<div>Bed</div>'), or with
// its classes: promptWindow('pixels__prompt', markup, SETTINGS_WINDOW_CLASS)
export function promptWindow(id, markup, className = 'prompt_win') {
  const win = makeElement('div', className, markup);
  win.id = id;
  document.body.appendChild(win);
  return win;
}

// the class that draws a swatch larger, as the one set (colorprompt.css)
const SWATCH_ACTIVE_CLASS = 'active-swatch';

// A row's worth of swatches in the colour prompt's style (.color-swatch), one per entry,
// filled with its colour when it has one:
// swatchesTemplate([{ id: 'hvac__swatch-0', title: 'White', color: '#ffffff' }])
export function swatchesTemplate(swatches) {
  let swatchesMarkup = '';
  swatches.forEach(swatch => {
    let colorAttribute = '';
    if (swatch.color) {
      colorAttribute = ` style="background-color: ${swatch.color}"`;
    }
    swatchesMarkup += `
        <div class="color-swatch" id="${swatch.id}" title="${swatch.title}"${colorAttribute}></div>`;
  });
  return swatchesMarkup;
}

// Draws the picked swatch larger and the rest as they are; none picked leaves them all
// the same. markSwatches([['hvac__swatch-0', false], ['hvac__swatch-2', true]])
export function markSwatches(swatchStates) {
  swatchStates.forEach(([swatchId, picked]) => {
    const swatch = document.getElementById(swatchId);
    if (swatch) {
      swatch.classList.toggle(SWATCH_ACTIVE_CLASS, picked === true);
    }
  });
}

// the icon riding on a slider's thumb (dropdowns.css)
const THUMB_ICON_CLASS = 'slider-thumb-icon';
// the part of the slider's range from which its thumb shows the high icon: halfway
const THUMB_ICON_HIGH_FRACTION = 0.5;
// the level at which a thumb with an off icon shows it: 0, not the slider's minimum, as a
// slider starting at 1 is still on there
const THUMB_ICON_OFF_LEVEL = 0;
// the input's own value property, which addThumbIcon() wraps on each slider it is given
const INPUT_VALUE_PROPERTY = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');

// Puts an icon on a wide slider's thumb, centred on it wherever it is dragged: the low
// icon on the bottom half of the range, the high icon from halfway up (or from the
// fraction `icons.highFraction`, when given, as the stars slider's zones ask), and the
// off icon, if `icons` has one, at level 0. `container` is the slider's
// .slider-wide_container, which the icon is placed in. The icon follows the slider
// while it is dragged and when code sets its value.
// addThumbIcon(row, slider, { off: 'fad fa-lightbulb-slash', low: 'fad fa-lightbulb',
//   high: 'fad fa-lightbulb-on' })
export function addThumbIcon(container, slider, icons) {
  const thumbIcon = makeElement('span', THUMB_ICON_CLASS);
  const iconElement = makeElement('i', icons.low);
  thumbIcon.appendChild(iconElement);
  container.appendChild(thumbIcon);
  const followSlider = () => {
    const sliderMin = Number(slider.min);
    const sliderRange = Number(slider.max) - sliderMin;
    const sliderLevel = Number(slider.value);
    const valueFromMin = sliderLevel - sliderMin;
    let valueFraction = 0;
    if (sliderRange > 0) {
      valueFraction = valueFromMin / sliderRange;
    }
    container.style.setProperty('--thumb-fraction', String(valueFraction));
    let highFraction = THUMB_ICON_HIGH_FRACTION;
    if (icons.highFraction !== undefined) {
      highFraction = icons.highFraction;
    }
    let iconClass = icons.low;
    if (valueFraction >= highFraction) {
      iconClass = icons.high;
    }
    const showsOff = icons.off && sliderLevel === THUMB_ICON_OFF_LEVEL;
    if (showsOff) {
      iconClass = icons.off;
    }
    if (iconElement.className !== iconClass) {
      iconElement.className = iconClass;
    }
  };
  // a value set by code fires no event, so the slider's own value property is wrapped
  Object.defineProperty(slider, 'value', {
    configurable: true,
    get() {
      return INPUT_VALUE_PROPERTY.get.call(slider);
    },
    set(newValue) {
      INPUT_VALUE_PROPERTY.set.call(slider, newValue);
      followSlider();
    }
  });
  slider.addEventListener('input', followSlider);
  followSlider();
}

// A wide slider (.slider-wide) in its track (.slider-wide_container), with `icons` on its
// thumb (addThumbIcon()), built as nodes for a window. `trackClass`, if given, is added to
// the track to size it. Answers { container, slider }; the caller adds its own listeners.
// makeIconSlider({ icons: { low: 'fad fa-turtle', high: 'fad fa-rabbit-fast' },
//   min: 0, max: 255, step: 1, value: 255, trackClass: 'pixels__slider' })
export function makeIconSlider(config) {
  const container = makeElement('div', 'slider-wide_container');
  if (config.trackClass) {
    container.classList.add(config.trackClass);
  }
  const slider = makeElement('input', 'slider-wide');
  slider.type = 'range';
  slider.min = config.min;
  slider.max = config.max;
  slider.step = config.step;
  slider.value = config.value;
  container.appendChild(slider);
  addThumbIcon(container, slider, config.icons);
  return { container, slider };
}

// Opens a URL in a new tab: GoToExtPage('media.home')
export function GoToExtPage(_path) {
  window.open("https://" + _path, "_blank");
}

// Calls handler(button) for every button press inside a window.
export function onButtons(win, handler) {
  win.addEventListener("click", (click_event) => {
    const button = click_event.target.closest('button');
    if (button) {
      handler(button);
    }
  });
}

// Swaps a button's label for its spinner: setSpinner('hfinmenu-text', 'hfinmenu-spinner', true)
export function setSpinner(textId, spinnerId, on, spinnerClass = 'btn-spinner') {
  const text = document.getElementById(textId);
  const spinner = document.getElementById(spinnerId);
  showSpinner(text, spinner, on, spinnerClass);
}

// setSpinner() for a label and spinner already in hand, as a window keeps its own, so a
// read still running from a closed window cannot reach the buttons of the next one.
// showSpinner(win.refreshText, win.refreshSpinner, true)
export function showSpinner(text, spinner, on, spinnerClass = 'btn-spinner') {
  if (!text || !spinner) {
    return;
  }
  if (on === true) {
    text.style.visibility = 'hidden';
    spinner.classList.add(spinnerClass);
  } else {
    // cleared rather than set to visible, so a hidden panel around it keeps it hidden
    text.style.visibility = '';
    spinner.classList.remove(spinnerClass);
  }
}

//// status icons ////

// A status icon is a small dot in a button's upper right corner that shows a device's
// state (roomstate.css). A button template given statusIds draws one per id, and
// whoever reads the devices paints them: showStatusIcon() with each reading, and
// idleStatusIcon() once the readings are no longer kept current. Each status kept
// current (the room's, the Pixels', core/statusrefresh.js) has the icons of its own
// status scope: the part of the page drawn with statusScopeAttribute().
const STATUS_ICON_CLASS = 'status-icon';
const STATUS_ICONS_CLASS = 'status-icons';
// a button with this many devices shows them as one circle split down the middle
const STATUS_ICONS_SPLIT_COUNT = 2;
const STATUS_ICONS_SPLIT_CLASS = 'status-icons--split';
// What a status icon shows, each state its class: on green, off black, error red, and
// for a player, starting while it is on its way to on, which only a kind draws
// (STATUS_ICON_KINDS), and for a set of LEDs, paused while it is lit with no effect
// running, the green dot. blank is a reading with nothing to show, as another button's
// icon already shows it: no dot is drawn (roomstate.css has no rule for it)
const STATUS_ICON_STATES = {
  on: 'status-on',
  off: 'status-off',
  error: 'status-error',
  starting: 'status-starting',
  paused: 'status-paused',
  blank: 'status-blank'
};
// with a state: a reading that is no longer current, its dot mostly transparent
const STATUS_ICON_IDLE_CLASS = 'status-idle';
// A status icon's kind draws its states its own way, in the dot's place and at its
// size (roomstate.css); with no kind an icon is the dot. A kind is made of two parts,
// each a class its icons take: plays, a solid green play while on, pulsing while
// starting, and blank while off, nothing while off. Each kind is its classes and the
// glyph its icons hold:
// playback, a player's: plays and is blank while off (stopped);
// leds, a set of LEDs': plays while an effect runs, the green dot while lit with none
// running (paused), and the black dot while off;
// marker, a mark that is there only while on: the green dot, and blank while off.
// An error is the red dot, as any icon's.
const STATUS_ICON_PLAYS_CLASS = 'status-icon--plays';
const STATUS_ICON_BLANK_OFF_CLASS = 'status-icon--blank-off';
const STATUS_ICON_PLAY_GLYPH = '<i class="fas fa-play status-icon__play"></i>';
const STATUS_ICON_KINDS = {
  playback: {
    kindClass: `${STATUS_ICON_PLAYS_CLASS} ${STATUS_ICON_BLANK_OFF_CLASS}`,
    glyphs: STATUS_ICON_PLAY_GLYPH
  },
  leds: {
    kindClass: STATUS_ICON_PLAYS_CLASS,
    glyphs: STATUS_ICON_PLAY_GLYPH
  },
  marker: {
    kindClass: STATUS_ICON_BLANK_OFF_CLASS,
    glyphs: ''
  }
};

// A status icon's element id: statusIconId('floor-lamp') -> 'status-icon-floor-lamp'
export function statusIconId(statusId) {
  return `status-icon-${statusId}`;
}

// A button's status icons in its upper right corner, one per id; '' with no ids. One id
// is a dot. Two are one dot split down the middle, the first device its left half and
// the second its right, each half an icon of its own to paint. More stand side by
// side. Each starts with no state, drawn only once it is given one. statusKind, one of
// STATUS_ICON_KINDS ('playback', 'leds', 'marker'), draws a button's one icon that
// kind's way.
// statusIconsTemplate(['desk-lamp']); statusIconsTemplate(['floor-lamp', 'floor-accent']);
// statusIconsTemplate(['relax'], 'playback')
export function statusIconsTemplate(statusIds, statusKind) {
  if (!statusIds || statusIds.length === 0) {
    return '';
  }
  let iconClass = STATUS_ICON_CLASS;
  let iconGlyphs = '';
  if (statusKind !== undefined) {
    const iconKind = STATUS_ICON_KINDS[statusKind];
    iconClass = `${iconClass} ${iconKind.kindClass}`;
    iconGlyphs = iconKind.glyphs;
  }
  let iconsMarkup = '';
  statusIds.forEach(statusId => {
    iconsMarkup += `<span class="${iconClass}" id="${statusIconId(statusId)}">${iconGlyphs}</span>`;
  });
  let iconsClass = STATUS_ICONS_CLASS;
  if (statusIds.length === STATUS_ICONS_SPLIT_COUNT) {
    iconsClass = `${iconsClass} ${STATUS_ICONS_SPLIT_CLASS}`;
  }
  return `<span class="${iconsClass}">${iconsMarkup}</span>`;
}

// The status icon drawn for an id, or null with none on the page: statusIcon('floor-lamp')
export function statusIcon(statusId) {
  return document.getElementById(statusIconId(statusId));
}

// the attribute that names the status scope a part of the page belongs to
const STATUS_SCOPE_ATTRIBUTE = 'data-status-scope';

// The attribute, for a template, that makes an element and all in it one status scope:
// its status icons are that status's to paint (statusIconsIn()), and a pick in it has
// that status alone read again (statusScopeOf()).
// `<fieldset class="btn-group" ${statusScopeAttribute('pixels')}>` -> data-status-scope="pixels"
export function statusScopeAttribute(scope) {
  return `${STATUS_SCOPE_ATTRIBUTE}="${scope}"`;
}

// The status scope an element is in, or null outside every scope:
// statusScopeOf(document.getElementById('btn-cmd-leds-off')) -> 'pixels'
export function statusScopeOf(element) {
  const scopeElement = element.closest(`[${STATUS_SCOPE_ATTRIBUTE}]`);
  if (scopeElement === null) {
    return null;
  }
  return scopeElement.getAttribute(STATUS_SCOPE_ATTRIBUTE);
}

// every status icon drawn in a status scope, as an array: statusIconsIn('room')
export function statusIconsIn(scope) {
  const icons = document.querySelectorAll(`[${STATUS_SCOPE_ATTRIBUTE}="${scope}"] .${STATUS_ICON_CLASS}`);
  return Array.from(icons);
}

// What a status icon shows, one of STATUS_ICON_STATES' names, or null with nothing read
// yet: statusIconState(statusIcon('relax')) -> 'on'
export function statusIconState(icon) {
  for (const [state, stateClass] of Object.entries(STATUS_ICON_STATES)) {
    if (icon.classList.contains(stateClass)) {
      return state;
    }
  }
  return null;
}

// Shows a reading on a status icon as current, in place of what it showed: 'on', 'off'
// or 'error', and for a player 'starting', for a set of LEDs 'paused', and 'blank' for
// a reading with nothing to show.
// showStatusIcon(statusIcon('floor-lamp'), 'on')
export function showStatusIcon(icon, state) {
  const stateClasses = Object.values(STATUS_ICON_STATES);
  icon.classList.remove(STATUS_ICON_IDLE_CLASS, ...stateClasses);
  icon.classList.add(STATUS_ICON_STATES[state]);
}

// Marks a status icon's reading as no longer current: its last state turned mostly
// transparent, so it is not mistaken for live. An error keeps its plain red.
export function idleStatusIcon(icon) {
  if (icon.classList.contains(STATUS_ICON_STATES.error)) {
    return;
  }
  icon.classList.add(STATUS_ICON_IDLE_CLASS);
}

//// status refresh ////

// A pick that changes a device has its status read again soon after, so the status
// icons show what it did (reportStatusPick() in dropdowns.js, refreshSoon() in
// statusrefresh.js): the status of the scope the pick is in (statusScopeOf()), or every
// status for a pick outside them all, as a scene's. Every item in the menu of a button
// that shows status icons is such a pick. A button with no status icon joins in when
// its template is given statusRefresh: true: a dropdown button for the items in its
// menu (the scenes), a plain button for its own press. An item that changes no
// device's on or off is left out with STATUS_NO_REFRESH_CLASS on its row, which a
// colour picker's row takes itself (buildColorPickerRow() in dropdowns.js):
// <a id="bed_leds-colorprompt" class="${STATUS_NO_REFRESH_CLASS}">
const STATUS_REFRESH_CLASS = 'status-refresh';
export const STATUS_NO_REFRESH_CLASS = 'no-status-refresh';

// the box dropdownButtonTemplate() draws a button and its menu in
const DROPDOWN_CLASS = 'dropdown';

// Do the items of the menu this element is in have their status read again: is its
// dropdown's button one that shows status icons, or one drawn with statusRefresh? The
// element is the menu or anything in it (a row); false outside a dropdown.
// dropdownRefreshesStatus(document.getElementById('menu-0'))
export function dropdownRefreshesStatus(element) {
  const dropdown = element.closest(`.${DROPDOWN_CLASS}`);
  if (dropdown === null) {
    return false;
  }
  if (dropdown.classList.contains(STATUS_REFRESH_CLASS)) {
    return true;
  }
  const statusIcons = dropdown.querySelector(`.${STATUS_ICONS_CLASS}`);
  return statusIcons !== null;
}

// Is this element, or what it is in, a plain button drawn with statusRefresh, whose
// press has its status read again?
// buttonRefreshesStatus(event.target)
export function buttonRefreshesStatus(element) {
  const button = element.closest(`.button.${STATUS_REFRESH_CLASS}`);
  return button !== null;
}

// Is this row left out of the status refresh (STATUS_NO_REFRESH_CLASS)?
export function rowSkipsStatusRefresh(rowElement) {
  return rowElement.classList.contains(STATUS_NO_REFRESH_CLASS);
}

//// button templates ////

// A button's inside: its icon, then its label. buttonLabelMarkup('fad fa-lamp-floor', 'Lamp')
function buttonLabelMarkup(iconClass, labelText, iconId) {
  let labelMarkup = '';
  if (iconClass) {
    let iconIdAttribute = '';
    if (iconId) {
      iconIdAttribute = ` id="${iconId}"`;
    }
    labelMarkup = `<i class="${iconClass}"${iconIdAttribute}></i>`;
  }
  if (labelText) {
    if (labelMarkup !== '') {
      labelMarkup += ' ';
    }
    labelMarkup += labelText;
  }
  return labelMarkup;
}

// the class that sizes a button's spinner to its icon (main.css)
const ICON_SPINNER_CLASS = 'icon-spinner';

// A button's inside: its label, or with config.spinnerId its label (config.textId) and the
// empty spinner setSpinner() turns, which with config.iconSpinner is the icon's size; then
// with config.statusIds its status icons, of config.statusKind when it has one
// (statusIconsTemplate()).
// buttonContentMarkup({ textId: 'x-text', spinnerId: 'x-spinner', iconSpinner: true }, label)
function buttonContentMarkup(config, labelMarkup) {
  const statusIconsMarkup = statusIconsTemplate(config.statusIds, config.statusKind);
  // a button with no spinner has a label with no id
  if (!config.spinnerId) {
    return `
    <span class="button__text">${labelMarkup}</span>${statusIconsMarkup}`;
  }
  let spinnerClass = 'button__text';
  if (config.iconSpinner === true) {
    spinnerClass = `${spinnerClass} ${ICON_SPINNER_CLASS}`;
  }
  return `
    <span class="button__text" id="${config.textId}">${labelMarkup}</span>
    <span class="${spinnerClass}" id="${config.spinnerId}"></span>${statusIconsMarkup}`;
}

// buttonClassNames('svropt_button') -> "button svropt_button"
function buttonClassNames(extraClass) {
  if (extraClass) {
    return `button ${extraClass}`;
  }
  return 'button';
}

// A plain button: a grid button or one of a window's own.
// config: buttonId, optional icon, iconId, label, buttonClass,
// textId + spinnerId (the label and its spinner), iconSpinner (the spinner the icon's size),
// statusIds (the devices whose status icons it shows, statusIconsTemplate()), statusKind
// (how its status icon is drawn, when not as the dot: 'playback', 'leds', 'marker'),
// statusRefresh (true: its press has its status read again soon)
export function gridButtonTemplate(config) {
  const labelMarkup = buttonLabelMarkup(config.icon, config.label, config.iconId);
  let buttonClass = buttonClassNames(config.buttonClass);
  if (config.statusRefresh === true) {
    buttonClass = `${buttonClass} ${STATUS_REFRESH_CLASS}`;
  }
  const buttonContent = buttonContentMarkup(config, labelMarkup);
  return `
  <button type="button" class="${buttonClass}" id="${config.buttonId}">${buttonContent}
  </button>`;
}

// A window's title: a group label (.btn-group-label, groups.css) centred over the window
// as .win-title, its icon then its text in capitals. setWindowTitle() changes it later.
// config: text, optional icon, titleId, iconId, titleClass, trailing (markup after the text)
// windowTitleTemplate({ icon: 'fad fa-stars', text: 'Pixels' })
export function windowTitleTemplate(config) {
  let titleClass = 'btn-group-label win-title';
  if (config.titleClass) {
    titleClass = `${titleClass} ${config.titleClass}`;
  }
  let titleIdAttribute = '';
  if (config.titleId) {
    titleIdAttribute = ` id="${config.titleId}"`;
  }
  let iconIdAttribute = '';
  if (config.iconId) {
    iconIdAttribute = ` id="${config.iconId}"`;
  }
  let iconClass = '';
  if (config.icon) {
    iconClass = config.icon;
  }
  let iconMarkup = '';
  if (config.icon || config.iconId) {
    iconMarkup = `<i class="${iconClass}"${iconIdAttribute}></i>`;
  }
  let titleText = '';
  if (config.text) {
    titleText = config.text;
  }
  let trailingMarkup = '';
  if (config.trailing) {
    trailingMarkup = config.trailing;
  }
  return `<div class="${titleClass}"${titleIdAttribute}>${iconMarkup}<span>${titleText}</span>${trailingMarkup}</div>`;
}

// Sets a windowTitleTemplate() title's text, and its icon when one is given (added to a
// title drawn without one), as plain text:
// setWindowTitle(titleElement, 'Light Log', 'fad fa-envelope-open-text')
export function setWindowTitle(titleElement, text, icon) {
  titleElement.querySelector('span').textContent = text;
  if (!icon) {
    return;
  }
  let iconElement = titleElement.querySelector(':scope > i:first-child');
  if (!iconElement) {
    iconElement = document.createElement('i');
    titleElement.prepend(iconElement);
  }
  iconElement.className = icon;
}

// A prompt window's text box in the site's one style (.text-box, .text-box--prompt):
// textBoxTemplate({ boxId: 'svropt__pwd-box', type: 'password' })
// config: boxId, optional type ("text" by default), placeholder, boxClass
export function textBoxTemplate(config) {
  let boxType = 'text';
  if (config.type) {
    boxType = config.type;
  }
  let boxClass = 'text-box text-box--prompt';
  if (config.boxClass) {
    boxClass = `${boxClass} ${config.boxClass}`;
  }
  let placeholderAttribute = '';
  if (config.placeholder) {
    placeholderAttribute = ` placeholder="${config.placeholder}"`;
  }
  return `
  <input type="${boxType}" class="${boxClass}" id="${config.boxId}"
    autocorrect="off" autocapitalize="none" spellcheck="false"${placeholderAttribute}>`;
}

// A grid button with the dropdown under it.
// config: buttonId, menuId, optional icon, iconId, label, buttonClass,
// textId + spinnerId (the label and its spinner), iconSpinner (the spinner the icon's
// size), statusIds (the devices whose status icons it shows, statusIconsTemplate()),
// statusKind (how its status icon is drawn, when not as the dot: 'playback', 'leds',
// 'marker'),
// statusRefresh (true: a pick in its menu has its status read again soon, as one
// in the menu of a button with status icons always does), menuClass ("ind-button" by
// default or "dd-button"), menuContent (rows held from the start)
export function dropdownButtonTemplate(config) {
  const labelMarkup = buttonLabelMarkup(config.icon, config.label, config.iconId);
  const buttonClass = buttonClassNames(config.buttonClass);
  let menuClass = 'ind-button';
  if (config.menuClass) {
    menuClass = config.menuClass;
  }
  let menuContent = '';
  if (config.menuContent) {
    menuContent = config.menuContent;
  }
  const buttonContent = buttonContentMarkup(config, labelMarkup);
  let dropdownClass = DROPDOWN_CLASS;
  if (config.statusRefresh === true) {
    dropdownClass = `${dropdownClass} ${STATUS_REFRESH_CLASS}`;
  }
  return `
  <div class="${dropdownClass}">
    <button type="button" class="${buttonClass}" id="${config.buttonId}">${buttonContent}
    </button>
    <div class="dd-content ${menuClass}" id="${config.menuId}">${menuContent}</div>
  </div>`;
}

//// delegated button listeners ////

// { elementId: handler }, filled by each template's registerListeners() call and
// read by the page's one click listener, so markup drawn later needs no binding.
const DELEGATED_LISTENERS = {};

// Adds { elementId: handler } pairs; the first handler for an id stays.
export function registerListeners(listeners) {
  for (const [elementId, handler] of Object.entries(listeners)) {
    if (!(elementId in DELEGATED_LISTENERS)) {
      DELEGATED_LISTENERS[elementId] = handler;
    }
  }
}

// the Close / Cancel button's icon
const CLOSE_BUTTON_ICON = 'fas fa-times';

// The site's one Close or Cancel button: an icon-only ✕ whose press calls onClose, through
// the page's delegated listener. Unlike registerListeners(), a button drawn again takes its
// newest onClose, so a window drawn on each opening may close over its own state.
// config: buttonId, onClose, optional buttonClass
// closeButtonTemplate({ buttonId: 'pixels__btn-close', onClose: () => closePixelsWindow() })
export function closeButtonTemplate(config) {
  DELEGATED_LISTENERS[config.buttonId] = config.onClose;
  return gridButtonTemplate({
    buttonId: config.buttonId,
    icon: CLOSE_BUTTON_ICON,
    buttonClass: config.buttonClass
  });
}

// Runs the handler of the nearest element with one, walking up from the click.
// Answers true when one ran.
export function dispatchRegisteredListener(clickedElement) {
  let currentElement = clickedElement;
  while (currentElement && currentElement !== document) {
    if (currentElement.id && DELEGATED_LISTENERS[currentElement.id]) {
      DELEGATED_LISTENERS[currentElement.id]();
      return true;
    }
    currentElement = currentElement.parentNode;
  }
  return false;
}

//// timing ////

// a promise that resolves after ms
export function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// Calls func at most once per limit ms, the last call of a burst on the trailing edge.
// cancel() drops a trailing call that has not fired.
export function requestThrottle(func, limit) {
  let lastFunc;
  let lastRan;
  // the newest deferred call's arguments, for flush(), until a send clears them
  let pendingArgs = null;
  const throttled = (...args) => {
    if (!lastRan) {
      func(...args);
      lastRan = Date.now();
    } else {
      clearTimeout(lastFunc);
      pendingArgs = args;
      lastFunc = setTimeout(() => {
        if ((Date.now() - lastRan) >= limit) {
          pendingArgs = null;
          func(...args);
          lastRan = Date.now();
        }
      }, limit - (Date.now() - lastRan));
    }
  };
  throttled.cancel = () => {
    clearTimeout(lastFunc);
    lastFunc = undefined;
    pendingArgs = null;
  };
  // sends the call the throttle is holding back now, if any
  throttled.flush = () => {
    if (pendingArgs === null) {
      return;
    }
    clearTimeout(lastFunc);
    const args = pendingArgs;
    pendingArgs = null;
    func(...args);
    lastRan = Date.now();
  };
  return throttled;
}

// Sends a slider's levels in the order they were set, so an earlier one held up on the way
// never lands after the last. Each command has one level on its way at a time; a level set
// meanwhile waits for its answer, and a newer one takes its place.
// const sendLevel = newestLevelSender(sendCmd); sendLevel('bedrm/pc', 'brpc_dual_set', '128')
// sendLevel.drop('bedrm/pc', 'brpc_dual_set') forgets the level waiting, if any
export function newestLevelSender(send) {
  // 'route/command' -> { waitingLevel }, null when none waits, for each level on its way
  const activeSends = new Map();
  const sendLevel = async (route, command, level) => {
    const sendKey = `${route}/${command}`;
    const activeSend = activeSends.get(sendKey);
    if (activeSend) {
      activeSend.waitingLevel = level;
      return;
    }
    const newSend = { waitingLevel: level };
    activeSends.set(sendKey, newSend);
    try {
      while (newSend.waitingLevel !== null) {
        const nextLevel = newSend.waitingLevel;
        newSend.waitingLevel = null;
        await send(route, command, nextLevel);
      }
    } finally {
      activeSends.delete(sendKey);
    }
  };
  sendLevel.drop = (route, command) => {
    const activeSend = activeSends.get(`${route}/${command}`);
    if (activeSend) {
      activeSend.waitingLevel = null;
    }
  };
  return sendLevel;
}

//// modules loaded on demand ////

// A module loaded by its first use, so the page starts on the code every model needs.
// const loadLists = onDemandModule(() => import('../apps/lists.js'), 'the lists window');
//   await loadLists()  the module, or null with the failure reported; the next use tries again
//   loadLists.loaded() the module if it is in, or null, without waiting
//   loadLists.preload() loads it quietly ahead of its first use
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

//// in-flight promises ////

// Holds a started promise on owner[key] until it settles.
export function trackPromise(owner, key, running) {
  owner[key] = running;
  // the catch stops the .finally() promise surfacing a rejection the caller handles
  running.finally(() => {
    if (owner[key] === running) {
      owner[key] = null;
    }
  }).catch(() => {});
  return running;
}

// Returns the promise in flight on owner[key], or starts one with factory().
export function singleFlight(owner, key, factory) {
  if (owner[key]) {
    return owner[key];
  }
  return trackPromise(owner, key, factory());
}

// Waits for a tracked promise however it settles; its starter reports failures.
export async function awaitQuiet(promise) {
  if (!promise) {
    return;
  }
  try {
    await promise;
  } catch (error) {
    // reported by the caller that started it
  }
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

//// shared search box ////

const SEARCH_GLASS_ICON = 'fa-search';
const SEARCH_GLASS_STYLE = 'fad';
const SEARCH_CLEAR_ICON = 'fa-times';
const SEARCH_CLEAR_STYLE = 'fas';

// The icon follows the box's content: a duotone magnifier while empty, else a solid cross
// that clears it.
function setSearchIcon(icon, value) {
  const clear = value !== "";
  icon.classList.toggle(SEARCH_CLEAR_ICON, clear);
  icon.classList.toggle(SEARCH_CLEAR_STYLE, clear);
  icon.classList.toggle(SEARCH_GLASS_ICON, !clear);
  icon.classList.toggle(SEARCH_GLASS_STYLE, !clear);
  icon.classList.toggle('search-row__icon--clear', clear);
}

// what was typed, ready to match against
export function searchTerm(value) {
  return String(value).trim().toLowerCase();
}

// one name against a searchTerm(); an empty term matches everything
export function searchMatches(text, term) {
  if (term === "") {
    return true;
  }
  return String(text).toLowerCase().indexOf(term) !== -1;
}

// Builds the search row (styled in lists.css). options:
//   tag        element to build the row from ('div', or 'a' in a menu)
//   id, boxId  ids for the row and box
//   rowClass   extra class on the row alone
//   partClass  class on the row and both parts (the menu's "nohide")
//   maxLength  longest term the box takes
//   value      what the box opens with
//   onSearch   called with the box's value on every change, clearing included
export function searchRowElement(options) {
  const row = document.createElement(options.tag || 'div');
  if (options.id) {
    row.id = options.id;
  }
  row.className = 'search-row';
  const icon = document.createElement('i');
  icon.className = `${SEARCH_GLASS_STYLE} ${SEARCH_GLASS_ICON} search-row__icon`;
  const box = document.createElement('input');
  box.type = "text";
  box.className = 'text-box search-row__box';
  if (options.boxId) {
    box.id = options.boxId;
  }
  if (options.rowClass) {
    row.className += ` ${options.rowClass}`;
  }
  if (options.partClass) {
    // on the icon too, or clearing a search would close the menu it is in
    row.className += ` ${options.partClass}`;
    icon.className += ` ${options.partClass}`;
    box.className += ` ${options.partClass}`;
  }
  box.placeholder = 'Search here...';
  box.setAttribute("autocorrect", "off");
  box.setAttribute("autocapitalize", "none");
  box.setAttribute("spellcheck", "false");
  if (options.maxLength) {
    box.maxLength = options.maxLength;
  }
  box.value = options.value ? String(options.value) : "";
  const report = () => {
    setSearchIcon(icon, box.value);
    options.onSearch(box.value);
  };
  const clear = () => {
    if (box.value === "") {
      return false; // a magnifier does nothing
    }
    box.value = "";
    report();
    return true;
  };
  // the press must not blur the box, or the keyboard drops away under a clear
  icon.addEventListener('pointerdown', (event) => event.preventDefault());
  icon.addEventListener('click', () => {
    if (clear()) {
      box.focus();
    }
  });
  box.addEventListener('input', report);
  box.addEventListener('keydown', (key_event) => {
    if (key_event.key === 'Escape') {
      key_event.preventDefault();
      clear();
      return;
    }
    if (key_event.key === 'Enter') {
      // rows filter as typed, so this only puts a keyboard away
      key_event.preventDefault();
      box.blur();
    }
  });
  row.appendChild(icon);
  row.appendChild(box);
  setSearchIcon(icon, box.value);
  return row;
}

//// drag to re-order ////

const DRAG_GRIP_CLASS = 'drag-grip';
const DRAG_GRIP_OFF_CLASS = 'drag-grip--off';

// grip handle for a draggable row; a fixed row's grip cannot drag
export function dragGripElement(fixed = false) {
  let className = DRAG_GRIP_CLASS;
  if (fixed === true) {
    className += ` ${DRAG_GRIP_OFF_CLASS}`;
  }
  return makeElement('span', className, '<i class="fad fa-grip-lines"></i>');
}

const DRAG_SCROLL_EDGE = 50;   // px from the scroll box's top or bottom where it starts to scroll
const DRAG_SCROLL_MAX = 1000;  // px per second at that edge's outer end and past it
const DRAG_SCROLL_STEP_MS = 50; // longest frame counted, so a stalled tab does not jump

// the nearest box above an element that scrolls up and down, or the page itself
function verticalScroller(element) {
  let box = element.parentElement;
  while (box && box !== document.body && box !== document.documentElement) {
    const overflowY = getComputedStyle(box).overflowY;
    const scrolls = overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay';
    if (scrolls && box.scrollHeight > box.clientHeight) {
      return box;
    }
    box = box.parentElement;
  }
  return document.scrollingElement || document.documentElement;
}

// Pointer drag re-ordering: the row moves in the DOM while dragged, and the caller
// reads the order back when onDrop fires. Held near the top or bottom of the box the rows
// scroll in, or past it, the box scrolls that way, faster the further out the pointer is,
// as an iOS list does. options: rowClass, onDrop
export class DragSort {

  // no drag until start() takes one
  constructor(options) {
    this.rowClass = options.rowClass;
    this.onDrop = options.onDrop;
    this.drag = null;
    this.scrollFrame = null; // the edge scroll's next frame, while it runs
  }

  // starts a drag from a pointerdown on a grip; true when it did
  start(event) {
    const grip = event.target.closest(`.${DRAG_GRIP_CLASS}`);
    if (!grip || grip.classList.contains(DRAG_GRIP_OFF_CLASS)) {
      return false;
    }
    const row = grip.closest(`.${this.rowClass}`);
    if (!row) {
      return false;
    }
    event.preventDefault();
    const scroller = verticalScroller(row);
    // startY is where the press was in the scrolled content, so scrolling moves the row too
    const contentY = event.clientY + scroller.scrollTop;
    this.drag = {
      row: row,
      grip: grip,
      pointer: event.pointerId,
      scroller: scroller,
      anchor: scroller.style.overflowAnchor, // put back when the drag ends
      clientY: event.clientY, // the pointer's last place on screen
      startY: contentY,
      offset: 0,
      frameTime: null,        // the edge scroll's last frame
      scrollCarry: 0          // the part of a pixel the edge scroll still owes
    };
    // Chrome's scroll anchoring would undo the edge scroll each time the row moves above
    // the rows in view
    scroller.style.overflowAnchor = 'none';
    row.classList.add("drag-row--active");
    grip.setPointerCapture(event.pointerId);
    return true;
  }

  // the next or previous row the dragged row may swap with, or null
  neighbour(row, forward) {
    let next = row.previousElementSibling;
    if (forward === true) {
      next = row.nextElementSibling;
    }
    if (!next || !next.classList.contains(this.rowClass)) {
      return null;
    }
    // rows that cannot be dragged hold their place
    if (next.querySelector(`.${DRAG_GRIP_OFF_CLASS}`)) {
      return null;
    }
    return next;
  }

  // follows the pointer, swapping past a neighbour's mid-point
  move(event) {
    const drag = this.drag;
    if (!drag || event.pointerId !== drag.pointer) {
      return;
    }
    event.preventDefault();
    drag.clientY = event.clientY;
    this.follow();
    this.startEdgeScroll();
  }

  // Places the dragged row under the pointer's spot in the content, swapping it past each
  // neighbour whose mid-point it crosses. At the last place it can take it stops, so it never
  // hangs past the rows and the edge scroll ends with them.
  follow() {
    const drag = this.drag;
    const contentY = drag.clientY + drag.scroller.scrollTop;
    drag.offset = contentY - drag.startY;
    let stepped = true;
    while (stepped) {
      const forward = drag.offset > 0;
      const other = this.neighbour(drag.row, forward);
      const reach = other ? other.offsetHeight : 0;
      stepped = other !== null && reach > 0 && Math.abs(drag.offset) > (reach / 2);
      if (stepped) {
        if (forward) {
          drag.row.parentNode.insertBefore(other, drag.row);
          drag.startY += reach;
          drag.offset -= reach;
        } else {
          drag.row.parentNode.insertBefore(drag.row, other);
          drag.startY -= reach;
          drag.offset += reach;
        }
      } else if (other === null) {
        drag.offset = 0;
      }
    }
    drag.row.style.transform = `translateY(${drag.offset}px)`;
  }

  // The edge scroll's speed in px per second for where the pointer is: 0 away from the edges,
  // rising to DRAG_SCROLL_MAX across the DRAG_SCROLL_EDGE band, negative for up. 0 too when
  // the box cannot go further that way.
  edgeSpeed() {
    const drag = this.drag;
    const scroller = drag.scroller;
    // the part of the box on screen
    let boxTop = 0;
    let boxBottom = window.innerHeight;
    if (scroller !== document.scrollingElement && scroller !== document.documentElement) {
      const rect = scroller.getBoundingClientRect();
      boxTop = Math.max(rect.top, 0);
      boxBottom = Math.min(rect.bottom, window.innerHeight);
    }
    const scrollMax = scroller.scrollHeight - scroller.clientHeight;
    const intoBottom = drag.clientY - (boxBottom - DRAG_SCROLL_EDGE);
    const intoTop = (boxTop + DRAG_SCROLL_EDGE) - drag.clientY;
    if (intoBottom > 0 && scroller.scrollTop < scrollMax) {
      const share = Math.min(intoBottom / DRAG_SCROLL_EDGE, 1);
      return share * DRAG_SCROLL_MAX;
    }
    if (intoTop > 0 && scroller.scrollTop > 0) {
      const share = Math.min(intoTop / DRAG_SCROLL_EDGE, 1);
      return -1 * share * DRAG_SCROLL_MAX;
    }
    return 0;
  }

  // runs the edge scroll while the pointer is at an edge, as the pointer can rest there
  startEdgeScroll() {
    if (this.scrollFrame !== null || this.edgeSpeed() === 0) {
      return;
    }
    this.drag.frameTime = null;
    this.drag.scrollCarry = 0;
    this.scrollFrame = requestAnimationFrame((time) => this.edgeScrollStep(time));
  }

  // One frame of the edge scroll: scrolls by the speed times the frame's length, moves the row
  // with it, and asks for the next frame until the pointer leaves the edge or the box ends.
  edgeScrollStep(time) {
    this.scrollFrame = null;
    const drag = this.drag;
    if (!drag) {
      return;
    }
    const speed = this.edgeSpeed();
    if (speed === 0) {
      return;
    }
    // the first frame only takes the time
    if (drag.frameTime !== null) {
      const frameMs = Math.min(time - drag.frameTime, DRAG_SCROLL_STEP_MS);
      // scrollTop keeps whole pixels on some browsers, so the rest waits for the next frame
      const wanted = (speed * frameMs / 1000) + drag.scrollCarry;
      const wholePixels = Math.trunc(wanted);
      drag.scrollCarry = wanted - wholePixels;
      drag.scroller.scrollTop += wholePixels;
      this.follow();
    }
    drag.frameTime = time;
    this.scrollFrame = requestAnimationFrame((nextTime) => this.edgeScrollStep(nextTime));
  }

  // ends the drag and reports the drop
  end(event) {
    const drag = this.drag;
    if (!drag || (event && event.pointerId !== drag.pointer)) {
      return;
    }
    this.cancel();
    this.onDrop();
  }

  // drops the drag without reporting it
  cancel() {
    const drag = this.drag;
    if (!drag) {
      return;
    }
    if (this.scrollFrame !== null) {
      cancelAnimationFrame(this.scrollFrame);
      this.scrollFrame = null;
    }
    drag.scroller.style.overflowAnchor = drag.anchor;
    drag.row.style.transform = "";
    drag.row.classList.remove("drag-row--active");
    if (drag.grip.hasPointerCapture(drag.pointer)) {
      drag.grip.releasePointerCapture(drag.pointer);
    }
    this.drag = null;
  }

  // is a row being dragged
  isDragging() {
    return this.drag !== null;
  }
}

//// shared edit lock ////

const LOCK_EXPIRE_MS = 75000; // a lock left behind is ignored after this
const LOCK_BEAT_MS = 15000;   // the owner re-stamps this often
const LOCK_SETTLE_MS = 600;   // lets a competing claim land before checking

// One editor at a time for a file several browsers open. The lock file, in the device's
// locks/ (named as the file it guards: locks/lists.txt), holds one row,
// OWNER_TOKEN|TIMESTAMP; a blank token or an expired stamp means free.
// new FileLock({ file, onLost })

export class FileLock {

  // options: file (the lock file's name in locks/), onLost()
  constructor(options) {
    this.file = options.file;
    this.onLost = options.onLost;
    this.owned = false;
    this.beatTimer = null;
    this.confirming = null;
    this.writing = null; // lock row on the wire, so writes cannot overtake
    // identifies this window in the lock row
    this.token = Date.now().toString(36) + Math.random().toString(36).substring(2, 8);
  }

  // the whole file: one row, held by this window or free
  line(held) {
    if (held === true) {
      return `${this.token}|${Date.now()}\n`;
    }
    return "|0\n";
  }

  // lock file text -> { token, stamp }; anything unreadable counts as free
  parse(text) {
    const free = { token: "", stamp: 0 };
    if (typeof text !== 'string' || text === "") {
      return free;
    }
    const rows = fileRows(text);
    if (rows.length === 0) {
      return free;
    }
    const cols = rows[0].split('|');
    if (cols.length < 2 || !isNumeric(cols[1])) {
      return free;
    }
    return { token: cols[0], stamp: Number(cols[1]) };
  }

  // is someone else editing, recently enough that they have not gone away
  busy(text) {
    if (text === null) {
      return false; // nothing to go on; claim() refuses on its own
    }
    const row = this.parse(text);
    if (row.token === "" || row.token === this.token) {
      return false;
    }
    return (Date.now() - row.stamp) < LOCK_EXPIRE_MS;
  }

  // the lock file text, or null
  async read() {
    return await readFile(this.file, LOCKS_FOLDER);
  }

  // Hands the free row to the browser to send as the page goes away. Answers only
  // whether the browser accepted it; the caller then calls abandon().
  sendFreeBeacon() {
    return sendFileBeacon(this.file, this.line(false), LOCKS_FOLDER);
  }

  // One write at a time, in order: a retried re-stamp landing after the free row
  // would leave the lock held by a window that has gone.
  write(text) {
    const previous = this.writing;
    return trackPromise(this, 'writing', this.runWrite(previous, text));
  }

  // waits for the previous write, then writes
  async runWrite(previous, text) {
    await awaitQuiet(previous);
    return await writeFile(this.file, text, LOCKS_FOLDER);
  }

  // Takes the lock, given the lock file's text. False when another window holds it, or on a failure.
  async claim(lockText) {
    if (lockText === null) {
      return false; // unreadable, so do not assume it is free
    }
    if (this.busy(lockText)) {
      return false;
    }
    this.owned = true;
    const sent = await this.write(this.line(true));
    if (sent !== true) {
      this.owned = false;
      return false;
    }
    this.startBeat();
    return true;
  }

  // Reads the row back after the settle pause: of two windows that claimed together,
  // the one whose token is not in the file stands down. Runs in the background;
  // settle() holds later writes until it lands.
  confirm() {
    return trackPromise(this, 'confirming', this.runConfirm());
  }

  // the confirm itself; true unless the lock was lost
  async runConfirm() {
    await sleep(LOCK_SETTLE_MS);
    if (this.owned !== true) {
      return true; // released or abandoned during the pause
    }
    const text = await this.read();
    if (text === null) {
      return true; // nothing to go on, so the claim stands
    }
    if (this.parse(text).token === this.token) {
      return true;
    }
    this.stopBeat();
    this.owned = false;
    this.onLost();
    return false;
  }

  // waits for a running confirm, so nothing is written while ownership is unknown
  async settle() {
    await awaitQuiet(this.confirming);
  }

  // starts re-stamping
  startBeat() {
    this.stopBeat();
    this.beatTimer = setInterval(() => this.refresh(), LOCK_BEAT_MS);
  }

  // stops re-stamping
  stopBeat() {
    if (this.beatTimer !== null) {
      clearInterval(this.beatTimer);
      this.beatTimer = null;
    }
  }

  // re-stamps the lock so it does not expire under an open window
  async refresh() {
    if (this.owned !== true) {
      return true;
    }
    return await this.write(this.line(true));
  }

  // writes the free row, after any confirm has settled
  async release() {
    this.stopBeat();
    await this.settle();
    if (this.owned !== true) {
      return true;
    }
    this.owned = false;
    return await this.write(this.line(false));
  }

  // drops the claim without writing anything
  abandon() {
    this.stopBeat();
    this.owned = false;
  }
}
