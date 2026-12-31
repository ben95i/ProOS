// Automate - the API: its addresses (apiURL(), commandURL()), commands and answers
// (sendCmd(), fetchAnswer(), readEventStream()), the Pico controllers' replies and
// request queue, the throttles that pace what is sent, and promises in flight.

import { HttpError, reportError, logError, describeCommand } from './error.js';
import { cleanString, isNumeric } from './utils.js';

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

//// throttles ////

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
