// Automate - Wi-Fi selector, opened by the Wi-Fi icon in a Pi's top bar (wifistatus.js): the
// Pi's Wi-Fi network in one window, as a phone's Wi-Fi settings. A card shows what the Pi is on (its network and address, or
// its hotspot), a "Use as hotspot" row holds a switch set to the mode the Pi reports, and
// a list of the networks the Pi hears, strongest first, leads each row with its signal
// and a lock. A tap opens the network's page in the list's place (signal, security,
// channel, band, a password box) with Connect; Add network asks for a name too.
// Every change (the switch, Connect) asks first, as it takes the page's connection away,
// then runs through /api/svrcmd and watches the Pi until it answers again:
//   wifilist             the status lines, then a scan (netmode.sh wifilist)
//   wifistatus           the status lines alone, asked while the selector waits
//   wifijoin [base64]    joins "NAME|$|PASSWORD", or with none the saved network; the Pi
//                        goes back to its hotspot or old network when it cannot join
//   apd                  starts the Pi's hotspot
// From the hotspot, joining a network is how a new Pi first gets onto the Wi-Fi: the
// page loses the Pi once it has joined, so the window says where to find it.
// Loaded on demand by main.js; App.wifiSelector while open. Each status it reads is handed
// to the top bar icon (actions.onStatus), so the icon follows what the window shows.

import { promptWindow, onButtons, gridButtonTemplate, closeButtonTemplate,
  windowTitleTemplate, setWindowTitle, makeElement, showSpinner, readEventStream,
  base64URLSafeEncode } from './utils.js';
import { removeDropdowns, spinnerIds } from './dropdowns.js';
import { reportError, reportException, showPopup } from './error.js';
import { parseWifiLine, emptyStatus, readStatusField, wifiCommandURL, readWiFiStatus,
  signalIcon, MODE_CLIENT, MODE_HOTSPOT, MODE_JOINING, MODE_OFF } from './wifistatus.js';
import ToggleSwitch from './switch.js';

//// settings ////

const WINDOW_ID = 'wifisel__prompt';
const LIST_COMMAND = 'wifilist';
const JOIN_COMMAND = 'wifijoin';
const HOTSPOT_COMMAND = 'apd';
// the Pi's address on its own hotspot (netmode.sh APD_MODE)
const HOTSPOT_ADDRESS = '192.168.10.1';
// how long the window waits for the Pi to answer after a change: a join may take
// netmode.sh's 'nmcli con up' (90 s), its settle time (20 s) and a hotspot start
const JOIN_WAIT_MS = 150000;
const HOTSPOT_WAIT_MS = 60000;
// the first status read after a change, then the next ones; each one given up on after
// POLL_TIMEOUT_MS, as a request to a Pi that has gone can hang
const FIRST_POLL_MS = 6000;
const POLL_MS = 3000;
const POLL_TIMEOUT_MS = 8000;
// a WPA passphrase's length, and a network name's longest in bytes
const PASSWORD_MIN = 8;
const PASSWORD_MAX = 63;
const SSID_MAX_BYTES = 32;
// the window's two views: the list, or one network's page
const VIEW_LIST = 'list';
const VIEW_DETAIL = 'detail';
const DETAIL_CLASS = 'is-detail';
const REFRESH_BUTTON = spinnerIds('wifisel__refresh');
// the progress dialog's phases: working ones show a spinner and no button
const PHASE_SENDING = 'sending';
const PHASE_WAITING = 'waiting';
const PHASE_DONE = 'done';
const PHASE_FAILED = 'failed';
const PHASE_HANDOFF = 'handoff';
const PROGRESS_ICONS = {
  [PHASE_DONE]: 'fas fa-check-circle',
  [PHASE_FAILED]: 'fas fa-exclamation-triangle',
  [PHASE_HANDOFF]: 'fad fa-info-circle'
};

//// networks ////

// A channel's band: 1-14 is 2.4 GHz, the rest 5 GHz. channelBand(36) -> '5'
export function channelBand(channel) {
  if (channel >= 1 && channel <= 14) {
    return '2.4';
  }
  return '5';
}

// Why the Pi cannot join a network, or '' when it can: its client profile is WPA-PSK on
// 2.4 GHz only (netmode.sh CLIENT_MODE). { bands: ['5'], ... } -> '5 GHz only'
export function joinBlocker(network) {
  const security = network.security;
  if (!network.bands.includes('2.4')) {
    return '5 GHz only';
  }
  if (security.includes('802.1X')) {
    return 'Enterprise';
  }
  if (isOpenSecurity(security)) {
    return 'Open network';
  }
  const hasPsk = security.includes('WPA1') || security.includes('WPA2');
  if (!hasPsk) {
    if (security.includes('WPA3')) {
      return 'WPA3 only';
    }
    return 'Unsupported security';
  }
  return '';
}

// whether nmcli's security field is an open network's: '' or '--'
function isOpenSecurity(security) {
  return security === '' || security === '--';
}

// The security as shown: its strongest kind. 'WPA1 WPA2' -> 'WPA2', '' -> 'Open'
export function securityText(security) {
  if (isOpenSecurity(security)) {
    return 'Open';
  }
  const parts = security.split(' ');
  const lastPart = parts[parts.length - 1];
  return lastPart;
}

// One row per network name from the access points the scan heard: the strongest one's
// signal, channel and security, every band heard, in use when any of them is; a hidden
// network (no name) is left out.
// [{ ssid: 'A', signal: 40, channel: 6 }, { ssid: 'A', signal: 70, channel: 36 }] ->
// [{ ssid: 'A', signal: 70, channel: 36, bands: ['2.4', '5'], blocker: '', ... }]
export function mergeNetworks(accessPoints) {
  const byName = new Map();
  accessPoints.forEach(point => {
    if (point.ssid === '') {
      return;
    }
    let network = byName.get(point.ssid);
    if (!network) {
      network = { ssid: point.ssid, signal: -1, security: point.security, channel: point.channel,
        bands: [], inUse: false, blocker: '' };
      byName.set(point.ssid, network);
    }
    const band = channelBand(point.channel);
    if (!network.bands.includes(band)) {
      network.bands.push(band);
    }
    if (point.signal > network.signal) {
      network.signal = point.signal;
      network.channel = point.channel;
      network.security = point.security;
    }
    if (point.inUse) {
      network.inUse = true;
    }
  });
  const networks = [...byName.values()];
  networks.forEach(network => {
    network.bands.sort();
    network.blocker = joinBlocker(network);
  });
  return networks;
}

// Row order, as a phone lists them: the network in use first, then the strongest
// signal, equal signals by name. networks.sort(compareNetworks)
export function compareNetworks(a, b) {
  if (a.inUse !== b.inUse) {
    if (a.inUse) {
      return -1;
    }
    return 1;
  }
  if (a.signal !== b.signal) {
    const strongerFirst = b.signal - a.signal;
    return strongerFirst;
  }
  return a.ssid.localeCompare(b.ssid);
}

// A signal in a word: 80 -> 'Excellent'
export function signalWord(signal) {
  if (signal >= 75) {
    return 'Excellent';
  }
  if (signal >= 50) {
    return 'Good';
  }
  if (signal >= 30) {
    return 'Fair';
  }
  return 'Weak';
}

// How old a kept scan is, in words: 'just now', '14 min ago', '3 h ago'
function scanAgeText(takenAt) {
  const ageMs = Date.now() - takenAt;
  const minutes = Math.floor(ageMs / 60000);
  if (minutes < 1) {
    return 'just now';
  }
  if (minutes < 60) {
    return `${minutes} min ago`;
  }
  const hours = Math.floor(minutes / 60);
  return `${hours} h ago`;
}

// The Pi's page on a network it joins, by its name: { host: 'ktchpi' } -> 'http://ktchpi.home'
function piHomeURL(status) {
  if (!status.host) {
    return '';
  }
  return `http://${status.host}.home`;
}

// The Pi's page on its own hotspot: 'http://192.168.10.1'
function hotspotURL() {
  return `http://${HOTSPOT_ADDRESS}`;
}

//// the Pi's commands ////

// Text as URL-safe base64 of its UTF-8 bytes, as servercmds.sh decodes it (a scanned
// network's name may hold any character, which btoa() alone refuses).
// encodeSettings('Café|$|password1') -> 'Q2Fmw6l8JHxwYXNzd29yZDE@'
function encodeSettings(text) {
  const bytes = new TextEncoder().encode(text);
  let binaryText = '';
  bytes.forEach(byte => {
    binaryText += String.fromCharCode(byte);
  });
  return base64URLSafeEncode(binaryText);
}

// a network name's length in bytes, as WPA counts it: 'Café' -> 5
function byteLength(text) {
  return new TextEncoder().encode(text).length;
}

// Reads the Pi's status and a scan into the selector, drawing as each line lands; a read
// already running is dropped. Ends once the scan has.
async function readWifi(selector) {
  stopWifiRead(selector);
  const readNumber = selector.readCount;
  const abortController = new AbortController();
  selector.readAbort = abortController;
  selector.accessPoints = [];
  selector.networks = [];
  selector.scanError = '';
  selector.scanTakenAt = 0;
  selector.readFailed = false;
  selector.scanning = true;
  const status = emptyStatus();
  const statusBefore = selector.status;
  drawSelector(selector);
  const isCurrent = () => readNumber === selector.readCount;
  try {
    const finished = await readEventStream(wifiCommandURL(LIST_COMMAND, ''), abortController.signal,
      (streamEvent) => {
        if (!isCurrent()) {
          return true;
        }
        if (streamEvent.type === 'text') {
          readListText(selector, status, streamEvent.text);
          drawSelector(selector);
          return false;
        }
        if (streamEvent.type === 'error') {
          reportException('reading the Wi-Fi networks', streamEvent.message);
          selector.readFailed = true;
          return true;
        }
        return streamEvent.type === 'done';
      });
    if (!isCurrent()) {
      return;
    }
    if (!finished) {
      selector.readFailed = true;
      reportError('reading the Wi-Fi networks', new TypeError('Load failed'));
    }
  } catch (error) {
    if (!isCurrent() || error.name === 'AbortError') {
      return;
    }
    reportError('reading the Wi-Fi networks', error);
    selector.readFailed = true;
  }
  selector.readAbort = null;
  selector.scanning = false;
  // a read that never got the Pi's status: the Pi did not answer
  if (selector.readFailed && selector.status === statusBefore) {
    selector.onStatus(null);
  }
  drawSelector(selector);
}

// Reads the wifilist output's lines into the selector: the status once its MODE line has
// come, the networks heard, a kept scan's age, or the reason there is no scan.
function readListText(selector, status, text) {
  const lines = text.split('\n');
  lines.forEach(line => {
    const parsed = parseWifiLine(line.trim());
    if (!parsed) {
      return;
    }
    if (parsed.kind === 'NET') {
      selector.accessPoints.push(parsed);
      selector.networks = mergeNetworks(selector.accessPoints).sort(compareNetworks);
      return;
    }
    if (parsed.kind === 'SCANAGE') {
      selector.scanTakenAt = parsed.value;
      return;
    }
    if (parsed.kind === 'SCANERR') {
      selector.scanError = parsed.value;
      return;
    }
    const statusRead = readStatusField(status, parsed);
    if (statusRead) {
      selector.status = { ...status };
      selector.onStatus(selector.status);
    }
  });
}

// Stops the read running, if any, as the window closes or a change begins.
function stopWifiRead(selector) {
  selector.readCount += 1;
  if (selector.readAbort) {
    selector.readAbort.abort();
    selector.readAbort = null;
  }
  selector.scanning = false;
}

// Runs a change's command through /api/svrcmd: { sent, reason }. A stream the network
// cut once the Pi had begun counts as sent, as the switch takes the network away.
async function runChangeCommand(command, commandArg) {
  const result = { sent: false, reason: '' };
  let begun = false;
  try {
    const finished = await readEventStream(wifiCommandURL(command, commandArg), undefined, (streamEvent) => {
      begun = true;
      if (streamEvent.type === 'error') {
        result.reason = streamEvent.message;
        return true;
      }
      if (streamEvent.type === 'done') {
        if (streamEvent.code === 0) {
          result.sent = true;
        } else {
          result.reason = `the Pi answered exit code ${streamEvent.code}`;
        }
        return true;
      }
      return false;
    });
    if (!finished && begun) {
      result.sent = true;
    }
    if (!finished && !begun) {
      result.reason = 'the Pi did not answer';
    }
  } catch (error) {
    if (begun) {
      result.sent = true;
    } else {
      result.reason = error.message;
    }
  }
  return result;
}

//// changes ////

// A change the selector applies:
//   { kind: 'hotspot' }                      start the hotspot
//   { kind: 'join', ssid, password }         save a network and join it
//   { kind: 'rejoin', ssid }                 join the saved network again
const CHANGE_HOTSPOT = 'hotspot';
const CHANGE_JOIN = 'join';
const CHANGE_REJOIN = 'rejoin';

// Why a network and password cannot be joined, or '': a name WPA would refuse, or a
// password, which a saved network may leave empty to keep its own.
// joinProblem('ProNet', 'short', false) -> 'A password is 8 to 63 characters'
export function joinProblem(ssid, password, isSaved) {
  if (ssid === '') {
    return 'Enter the network name';
  }
  if (byteLength(ssid) > SSID_MAX_BYTES) {
    return `A network name is at most ${SSID_MAX_BYTES} bytes`;
  }
  if (password === '') {
    if (isSaved) {
      return '';
    }
    return 'Enter the password';
  }
  const tooShort = password.length < PASSWORD_MIN;
  const tooLong = password.length > PASSWORD_MAX;
  if (tooShort || tooLong) {
    return `A password is ${PASSWORD_MIN} to ${PASSWORD_MAX} characters`;
  }
  return '';
}

// whether a change takes the Pi off its hotspot, where this page then loses it for good
function leavesHotspot(status, change) {
  return status.mode === MODE_HOTSPOT && change.kind !== CHANGE_HOTSPOT;
}

// The Pi's connection now, in words: 'its hotspot "Bedroom"', '"ProNet"'
function currentText(status) {
  if (status.mode === MODE_HOTSPOT) {
    return `its hotspot "${status.hotspot}"`;
  }
  if (status.mode === MODE_CLIENT && status.saved) {
    return `"${status.saved}"`;
  }
  return 'its current network';
}

// The disconnect prompt for a change: its icon, title, sentence and OK button's label.
function confirmText(status, change) {
  if (change.kind === CHANGE_HOTSPOT) {
    return {
      icon: 'fad fa-broadcast-tower',
      title: 'Start Hotspot',
      message: `The Pi will leave ${currentText(status)} and start its hotspot "${status.hotspot}". ` +
        `To reach it again, join the Wi-Fi "${status.hotspot}" and open ${hotspotURL()}.`,
      ok: 'Start'
    };
  }
  let verb = 'join';
  if (change.kind === CHANGE_REJOIN) {
    verb = 'rejoin';
  }
  if (leavesHotspot(status, change)) {
    let where = 'its address on that network';
    const home = piHomeURL(status);
    if (home) {
      where = home;
    }
    return {
      icon: 'fad fa-wifi',
      title: 'Join Network',
      message: `The Pi will stop its hotspot "${status.hotspot}" and ${verb} "${change.ssid}". ` +
        `Then connect this device to "${change.ssid}" and open ${where}. If the Pi cannot ` +
        `join, it starts its hotspot again within two minutes.`,
      ok: 'Join'
    };
  }
  return {
    icon: 'fad fa-wifi',
    title: 'Join Network',
    message: `The Pi will leave ${currentText(status)} and ${verb} "${change.ssid}". This page ` +
      `waits for it to answer again. If the Pi cannot join, it goes back to ` +
      `${currentText(status)} within two minutes.`,
    ok: 'Join'
  };
}

// a change's command and its argument: the join's settings, or none
function changeCommand(change) {
  if (change.kind === CHANGE_HOTSPOT) {
    return { command: HOTSPOT_COMMAND, commandArg: '' };
  }
  if (change.kind === CHANGE_JOIN) {
    const settings = encodeSettings(`${change.ssid}|$|${change.password}`);
    return { command: JOIN_COMMAND, commandArg: settings };
  }
  return { command: JOIN_COMMAND, commandArg: '' };
}

// Applies a change: asks first, sends it, then watches the Pi until it answers or the
// wait runs out, the progress dialog showing each step. False when cancelled at the
// prompt, true once sent or refused.
async function applyChange(selector, change) {
  const status = selector.status;
  const confirmed = await confirmDialog(selector, confirmText(status, change));
  if (!confirmed || selector.closed) {
    return false;
  }
  selector.busy = true;
  stopWifiRead(selector);
  drawSelector(selector);
  showProgress(selector, { phase: PHASE_SENDING, text: 'Sending the settings...' });
  const { command, commandArg } = changeCommand(change);
  const sendResult = await runChangeCommand(command, commandArg);
  if (selector.closed) {
    return true;
  }
  if (!sendResult.sent) {
    selector.busy = false;
    reportException('switching the Wi-Fi network', sendResult.reason);
    showProgress(selector, { phase: PHASE_FAILED, text: `Not applied: ${sendResult.reason}` });
    return true;
  }
  await watchChange(selector, status, change);
  selector.busy = false;
  return true;
}

// Waits for the Pi to answer after a change and shows how it went: done when it came
// back as asked, failed when it came back otherwise, and, when it did not come back
// in time, where to find it (it has left this page's network, or could not rejoin).
async function watchChange(selector, status, change) {
  let waitMs = JOIN_WAIT_MS;
  if (change.kind === CHANGE_HOTSPOT) {
    waitMs = HOTSPOT_WAIT_MS;
  }
  const waitingText = waitingMessage(status, change);
  const startedAt = Date.now();
  let nextPollMs = FIRST_POLL_MS;
  while (!selector.closed) {
    const elapsedMs = Date.now() - startedAt;
    const leftMs = waitMs - elapsedMs;
    if (leftMs <= 0) {
      break;
    }
    const secondsLeft = Math.ceil(leftMs / 1000);
    showProgress(selector, { phase: PHASE_WAITING, text: waitingText.text, link: waitingText.link,
      secondsLeft: secondsLeft });
    await countDown(selector, Math.min(nextPollMs, leftMs), status, change, waitingText, startedAt, waitMs);
    nextPollMs = POLL_MS;
    if (selector.closed) {
      return;
    }
    const answer = await readWiFiStatus(POLL_TIMEOUT_MS);
    if (selector.closed) {
      return;
    }
    if (answer === null || answer.mode === MODE_JOINING) {
      continue;
    }
    selector.onStatus(answer);
    showOutcome(selector, status, change, answer);
    return;
  }
  if (!selector.closed) {
    showHandoff(selector, status, change);
  }
}

// Sleeps for a wait, redrawing the seconds left every second.
async function countDown(selector, sleepMs, status, change, waitingText, startedAt, waitMs) {
  const endAt = Date.now() + sleepMs;
  while (!selector.closed && Date.now() < endAt) {
    const stepMs = Math.min(1000, endAt - Date.now());
    await new Promise(resolve => setTimeout(resolve, stepMs));
    const leftMs = waitMs - (Date.now() - startedAt);
    const secondsLeft = Math.max(0, Math.ceil(leftMs / 1000));
    if (!selector.closed) {
      showProgress(selector, { phase: PHASE_WAITING, text: waitingText.text, link: waitingText.link,
        secondsLeft: secondsLeft });
    }
  }
}

// What the progress dialog says while it waits: { text, link }
function waitingMessage(status, change) {
  if (change.kind === CHANGE_HOTSPOT) {
    return {
      text: `Starting the hotspot. Join the Wi-Fi "${status.hotspot}" and open ${hotspotURL()}.`,
      link: hotspotURL()
    };
  }
  if (leavesHotspot(status, change)) {
    const home = piHomeURL(status);
    let steps = `Connect this device to "${change.ssid}".`;
    if (home) {
      steps = `Connect this device to "${change.ssid}" and open ${home}.`;
    }
    return {
      text: `The hotspot is stopping. ${steps} If the Pi cannot join, its hotspot ` +
        `"${status.hotspot}" is back within two minutes.`,
      link: home
    };
  }
  return { text: `Waiting for the Pi to join "${change.ssid}"...`, link: '' };
}

// The Pi answered: done when it is on what the change asked for, failed otherwise.
function showOutcome(selector, status, change, answer) {
  if (change.kind === CHANGE_HOTSPOT) {
    if (answer.mode === MODE_HOTSPOT) {
      showProgress(selector, { phase: PHASE_DONE, title: 'Hotspot On',
        text: `The hotspot "${answer.hotspot}" is on.` });
      return;
    }
    showProgress(selector, { phase: PHASE_FAILED,
      text: `The hotspot did not start: the Pi is still on ${currentText(answer)}.` });
    return;
  }
  const joined = answer.mode === MODE_CLIENT && answer.saved === change.ssid;
  if (joined) {
    let link = '';
    if (leavesHotspot(status, change)) {
      link = piHomeURL(answer);
    }
    showProgress(selector, { phase: PHASE_DONE, title: 'Connected', link: link,
      text: `Joined "${answer.saved}" at ${answer.address}.` });
    return;
  }
  let advice = 'Check the password and try again.';
  if (change.kind === CHANGE_REJOIN) {
    advice = `Check that "${change.ssid}" is in range.`;
  }
  showProgress(selector, { phase: PHASE_FAILED,
    text: `Could not join "${change.ssid}": the Pi is back on ${currentText(answer)}. ${advice}` });
}

// The Pi did not answer in time: it has left this page's network (a join from the
// hotspot, a hotspot start), or it is on a network this device is not on.
function showHandoff(selector, status, change) {
  if (change.kind === CHANGE_HOTSPOT) {
    showProgress(selector, { phase: PHASE_HANDOFF, title: 'Hotspot Started', link: hotspotURL(),
      text: `Join the Wi-Fi "${status.hotspot}" and open ${hotspotURL()} to reach the Pi.` });
    return;
  }
  const home = piHomeURL(status);
  let steps = `Connect this device to "${change.ssid}" to reach it.`;
  if (home) {
    steps = `Connect this device to "${change.ssid}" and open ${home}.`;
  }
  if (leavesHotspot(status, change)) {
    showProgress(selector, { phase: PHASE_HANDOFF, title: 'Hotspot Stopped', link: home,
      text: `The Pi left its hotspot to join "${change.ssid}". ${steps} If it could not ` +
        `join, its hotspot "${status.hotspot}" is back.` });
    return;
  }
  showProgress(selector, { phase: PHASE_HANDOFF, title: 'No Answer', link: home,
    text: `The Pi has not answered here. ${steps} If it could not join, it is back on ` +
      `${currentText(status)}.` });
}

//// dialogs ////

// The disconnect prompt over the window, in the lists window's dialog style (as the
// Archive password): resolves true on its OK, false on Cancel or Escape.
function confirmDialog(selector, prompt) {
  return new Promise(resolve => {
    const overlay = makeElement('div', 'list__overlay wifisel__overlay');
    overlay.innerHTML = `
    <div class="list__dialog wifisel__dialog">
      ${windowTitleTemplate({ icon: prompt.icon, text: prompt.title })}
      <div class="wifisel__dialog-warn"><i class="fad fa-exclamation-triangle"></i> Network will disconnect</div>
      <div class="wifisel__dialog-msg" id="wifisel__confirm-msg"></div>
      <div class="list__dialog-btns">
        ${closeButtonTemplate({
          buttonId: 'wifisel__confirm-cancel',
          onClose: () => finish(false),
          buttonClass: 'list__dlg-btn'
        })}
        ${gridButtonTemplate({
          buttonId: 'wifisel__confirm-ok',
          icon: 'fas fa-check',
          label: prompt.ok,
          buttonClass: 'list__dlg-btn'
        })}
      </div>
    </div>`;
    // set as text: a network's name comes from the air
    overlay.querySelector('#wifisel__confirm-msg').textContent = prompt.message;
    selector.win.appendChild(overlay);
    selector.confirmCancel = () => finish(false);
    onButtons(overlay, (button) => {
      if (button.id === 'wifisel__confirm-ok') {
        finish(true);
      }
    });
    const onKey = (keyEvent) => {
      if (keyEvent.key === 'Escape') {
        finish(false);
      }
    };
    document.addEventListener('keydown', onKey);
    // removes the prompt and settles with the answer, once
    function finish(answer) {
      document.removeEventListener('keydown', onKey);
      selector.confirmCancel = null;
      overlay.remove();
      resolve(answer);
    }
  });
}

// Draws the change's progress over the window, in the same dialog style: a spinner while
// it sends and waits, then a check, an alert or a note, with OK. While it waits, Close
// (✕) stops watching and closes the window; the change goes on on the Pi. A link shows
// the Pi's page on the network it went to. progress: { phase, text, title, link, secondsLeft }
function showProgress(selector, progress) {
  const win = selector.win;
  let overlay = win.querySelector('#wifisel__progress');
  if (!overlay) {
    overlay = makeElement('div', 'list__overlay wifisel__overlay');
    overlay.id = 'wifisel__progress';
    overlay.innerHTML = `
    <div class="list__dialog wifisel__dialog">
      ${windowTitleTemplate({ icon: 'fad fa-wifi', text: 'Switching Network', titleId: 'wifisel__progress-title' })}
      <div class="wifisel__progress-icon" id="wifisel__progress-icon"></div>
      <div class="wifisel__dialog-msg" id="wifisel__progress-text"></div>
      <div class="wifisel__progress-count" id="wifisel__progress-count"></div>
      <a class="wifisel__progress-link" id="wifisel__progress-link" target="_blank" rel="noopener"></a>
      <div class="list__dialog-btns wifisel__progress-btns">
        ${closeButtonTemplate({
          buttonId: 'wifisel__progress-close',
          onClose: () => closeWiFiSelector(),
          buttonClass: 'list__dlg-btn'
        })}
        ${gridButtonTemplate({
          buttonId: 'wifisel__progress-ok',
          icon: 'fas fa-check',
          label: 'OK',
          buttonClass: 'list__dlg-btn'
        })}
      </div>
    </div>`;
    win.appendChild(overlay);
    onButtons(overlay, (button) => {
      if (button.id === 'wifisel__progress-ok') {
        finishProgress(selector);
      }
    });
  }
  selector.progressPhase = progress.phase;
  const working = progress.phase === PHASE_SENDING || progress.phase === PHASE_WAITING;
  const iconBox = overlay.querySelector('#wifisel__progress-icon');
  iconBox.className = `wifisel__progress-icon is-${progress.phase}`;
  if (working) {
    iconBox.replaceChildren(makeElement('span', 'btn-spinner'));
  } else {
    iconBox.replaceChildren(makeElement('i', PROGRESS_ICONS[progress.phase]));
  }
  const titleRow = overlay.querySelector('#wifisel__progress-title');
  if (progress.phase === PHASE_FAILED) {
    setWindowTitle(titleRow, 'Not Connected', 'fad fa-wifi-slash');
  } else if (progress.title) {
    setWindowTitle(titleRow, progress.title, 'fad fa-wifi');
  }
  overlay.querySelector('#wifisel__progress-text').textContent = progress.text;
  let countText = '';
  if (progress.phase === PHASE_WAITING && progress.secondsLeft) {
    countText = `Waiting for the Pi · ${progress.secondsLeft} s`;
  }
  overlay.querySelector('#wifisel__progress-count').textContent = countText;
  const link = overlay.querySelector('#wifisel__progress-link');
  if (progress.link) {
    link.href = progress.link;
    link.replaceChildren(makeElement('i', 'fad fa-external-link-alt'), document.createTextNode(` ${progress.link}`));
    link.style.display = '';
  } else {
    link.style.display = 'none';
  }
  const sending = progress.phase === PHASE_SENDING;
  const waiting = progress.phase === PHASE_WAITING;
  let buttonsVisibility = '';
  if (sending) {
    buttonsVisibility = 'hidden';
  }
  overlay.querySelector('.wifisel__progress-btns').style.visibility = buttonsVisibility;
  let closeDisplay = 'none';
  if (waiting) {
    closeDisplay = '';
  }
  let okDisplay = '';
  if (working) {
    okDisplay = 'none';
  }
  overlay.querySelector('#wifisel__progress-close').style.display = closeDisplay;
  overlay.querySelector('#wifisel__progress-ok').style.display = okDisplay;
}

// The progress dialog's OK: after a handoff the Pi is no longer on this page's network,
// so the window closes; otherwise the list is read again.
function finishProgress(selector) {
  const overlay = selector.win.querySelector('#wifisel__progress');
  if (overlay) {
    overlay.remove();
  }
  if (selector.progressPhase === PHASE_HANDOFF) {
    closeWiFiSelector();
    return;
  }
  showList(selector);
  readWifi(selector);
}

//// the window ////

// the window's markup: the title, the card, the mode row, the list and a network's page
// (one shown at a time), then Close, Back (a network's page only) and Refresh
function selectorTemplate() {
  return `
    ${windowTitleTemplate({ icon: 'fad fa-wifi', text: 'WiFi' })}
    <div class="wifisel__card">
      <span class="wifisel__card-icon" id="wifisel__card-icon"></span>
      <span class="wifisel__card-text">
        <span class="wifisel__card-main" id="wifisel__card-main"></span>
        <span class="wifisel__card-sub" id="wifisel__card-sub"></span>
      </span>
    </div>
    <div class="wifisel__mode">
      <span class="wifisel__mode-text">
        <span class="wifisel__mode-main">Use as hotspot</span>
        <span class="wifisel__mode-sub" id="wifisel__mode-sub"></span>
      </span>
      <span class="wifisel__mode-slot" id="wifisel__mode-slot"></span>
    </div>
    <div class="wifisel__list scroll-bar-style" id="wifisel__list"></div>
    <div class="wifisel__detail scroll-bar-style" id="wifisel__detail">
      <span class="wifisel__detail-icon" id="wifisel__detail-icon"></span>
      <div class="wifisel__detail-name" id="wifisel__detail-name"></div>
      <div class="wifisel__chips" id="wifisel__chips"></div>
      <input class="text-box wifisel__box" id="wifisel__ssid" placeholder="Network name"
        autocapitalize="none" autocomplete="off" spellcheck="false">
      <div class="wifisel__pwd">
        <input class="text-box wifisel__box" id="wifisel__password" type="password" placeholder="Password"
          autocapitalize="none" autocomplete="off" spellcheck="false">
        <button type="button" class="wifisel__eye" id="wifisel__btn-eye"><i class="fad fa-eye"></i></button>
      </div>
      <div class="list__pwerr wifisel__problem" id="wifisel__problem"></div>
      ${gridButtonTemplate({
        buttonId: 'wifisel__btn-connect',
        icon: 'fad fa-wifi',
        label: 'Connect',
        buttonClass: 'wifisel__connect'
      })}
    </div>
    <div class="popup-actions wifisel__actions">
      ${closeButtonTemplate({
        buttonId: 'wifisel__btn-close',
        onClose: () => closeWiFiSelector(),
        buttonClass: 'wifisel__act'
      })}
      ${gridButtonTemplate({ buttonId: 'wifisel__btn-back', icon: 'fad fa-arrow-left', buttonClass: 'wifisel__act' })}
      ${gridButtonTemplate({
        buttonId: 'wifisel__btn-refresh',
        icon: 'fad fa-sync-alt',
        buttonClass: 'wifisel__act',
        ...REFRESH_BUTTON,
        iconSpinner: true
      })}
    </div>`;
}

// Opens the selector and reads the Pi's Wi-Fi. actions.onStatus(status) is handed each
// status it reads (null when the Pi did not answer), as the top bar icon redraws itself
// from them. openWiFiSelector({ onStatus })
export function openWiFiSelector(actions = {}) {
  if (App.wifiSelector) {
    return;
  }
  removeDropdowns();
  const win = promptWindow(WINDOW_ID, selectorTemplate(), 'prompt_win wifisel');
  const selector = {
    win: win,
    onStatus: actions.onStatus || (() => {}),
    closed: false,
    // what the Pi last reported: { saved, address, hotspot, host, mode }, null until read
    status: null,
    accessPoints: [],
    // merged by name and sorted
    networks: [],
    // a kept scan's time (the Pi is a hotspot), 0 for a fresh scan
    scanTakenAt: 0,
    // the Pi's reason it has no scan
    scanError: '',
    scanning: false,
    readFailed: false,
    readCount: 0,
    readAbort: null,
    view: VIEW_LIST,
    // the network whose page is shown, null for Add network
    picked: null,
    // where the switch stands while a change is asked for, null to show the Pi's mode
    switchWanted: null,
    // a change is being sent or watched
    busy: false,
    progressPhase: null,
    confirmCancel: null,
    modeSwitch: null,
    nameBox: win.querySelector('#wifisel__ssid'),
    passwordBox: win.querySelector('#wifisel__password'),
    problemLine: win.querySelector('#wifisel__problem')
  };
  App.wifiSelector = selector;
  selector.modeSwitch = new ToggleSwitch(win.querySelector('#wifisel__mode-slot'), {
    id: 'wifisel__mode',
    command: 'hotspot',
    checked: false,
    width: '84px',
    height: '40px',
    onToggle: (payload) => flipMode(selector, payload.cmd === 'hotspoton')
  });
  selector.modeSwitch.activate();
  onButtons(win, (button) => pressButton(selector, button));
  [selector.nameBox, selector.passwordBox].forEach(box => {
    box.addEventListener('keydown', (keyEvent) => {
      selector.problemLine.textContent = '';
      if (keyEvent.key === 'Enter') {
        connect(selector);
      }
    });
  });
  win.querySelector('#wifisel__list').addEventListener('click', (clickEvent) => pressRow(selector, clickEvent));
  drawSelector(selector);
  readWifi(selector);
}

// Closes the selector: stops its read and its wait, and removes its switch and window. A
// change already sent goes on on the Pi.
export function closeWiFiSelector() {
  const selector = App.wifiSelector;
  if (!selector) {
    return;
  }
  App.wifiSelector = null;
  selector.closed = true;
  if (selector.confirmCancel) {
    selector.confirmCancel();
  }
  stopWifiRead(selector);
  selector.modeSwitch.destroy();
  selector.win.remove();
}

// The window's buttons: Back (a network's page to the list; hidden on the list), Refresh,
// Connect and the password's show button.
function pressButton(selector, button) {
  if (button.id === 'wifisel__btn-back') {
    showList(selector);
    drawSelector(selector);
    return;
  }
  if (selector.busy) {
    return;
  }
  if (button.id === 'wifisel__btn-refresh') {
    readWifi(selector);
  }
  if (button.id === 'wifisel__btn-connect') {
    connect(selector);
  }
  if (button.id === 'wifisel__btn-eye') {
    togglePasswordShown(selector, button);
  }
}

// shows or hides the password's letters, the eye showing which
function togglePasswordShown(selector, button) {
  const passwordBox = selector.passwordBox;
  const wasShown = passwordBox.type === 'text';
  if (wasShown) {
    passwordBox.type = 'password';
    button.querySelector('i').className = 'fad fa-eye';
  } else {
    passwordBox.type = 'text';
    button.querySelector('i').className = 'fad fa-eye-slash';
  }
}

// A tap on the list: a network's row opens its page, Add network an empty one; the
// network in use and one the Pi cannot join do nothing.
function pressRow(selector, clickEvent) {
  const row = clickEvent.target.closest('.wifisel__row');
  if (!row || selector.busy || !selector.status) {
    return;
  }
  if (row.classList.contains('is-disabled') || row.classList.contains('is-current')) {
    return;
  }
  if (row.classList.contains('wifisel__add')) {
    showDetail(selector, null);
    return;
  }
  const network = selector.networks.find(listed => listed.ssid === row.dataset.ssid);
  if (network) {
    showDetail(selector, network);
  }
}

// The switch was flipped: on starts the hotspot, off leaves it for the saved network;
// each asks first, and the switch goes back when cancelled. Off with no saved network
// asks for one from the list instead.
async function flipMode(selector, wantHotspot) {
  const status = selector.status;
  if (!status || selector.busy || !modeCanSwitch(status)) {
    drawSelector(selector);
    return;
  }
  showList(selector);
  const isHotspot = status.mode === MODE_HOTSPOT;
  if (wantHotspot === isHotspot) {
    drawSelector(selector);
    return;
  }
  let change = { kind: CHANGE_HOTSPOT };
  if (!wantHotspot) {
    if (!status.saved) {
      drawSelector(selector);
      showPopup('[WiFi] Pick a network below to join it; the hotspot stops once the Pi joins.');
      return;
    }
    change = { kind: CHANGE_REJOIN, ssid: status.saved };
  }
  selector.switchWanted = wantHotspot;
  drawSelector(selector);
  await applyChange(selector, change);
  selector.switchWanted = null;
  if (!selector.closed) {
    drawSelector(selector);
  }
}

// Connect on a network's page: joins it with the password typed, or rejoins the saved
// network with its own password when the box is left empty.
async function connect(selector) {
  if (selector.view !== VIEW_DETAIL || selector.busy || !selector.status) {
    return;
  }
  const status = selector.status;
  let ssid = selector.nameBox.value;
  if (selector.picked) {
    ssid = selector.picked.ssid;
  }
  const password = selector.passwordBox.value;
  const isSaved = ssid !== '' && ssid === status.saved;
  const problem = joinProblem(ssid, password, isSaved);
  if (problem !== '') {
    selector.problemLine.textContent = problem;
    return;
  }
  let change = { kind: CHANGE_JOIN, ssid: ssid, password: password };
  if (password === '') {
    change = { kind: CHANGE_REJOIN, ssid: ssid };
  }
  await applyChange(selector, change);
}

// Whether the switch can be used: not before the Pi has said its mode, while it is
// switching networks, or with its Wi-Fi off.
function modeCanSwitch(status) {
  if (!status) {
    return false;
  }
  return status.mode === MODE_CLIENT || status.mode === MODE_HOTSPOT;
}

// Shows a network's page in the list's place, its password box empty; null for Add
// network, which asks for the name too. On the hotspot the switch moves to off, as
// joining a network is what ends the hotspot.
function showDetail(selector, network) {
  const win = selector.win;
  const status = selector.status;
  selector.view = VIEW_DETAIL;
  selector.picked = network;
  if (status.mode === MODE_HOTSPOT) {
    selector.switchWanted = false;
  }
  selector.nameBox.value = '';
  selector.passwordBox.value = '';
  selector.passwordBox.type = 'password';
  win.querySelector('#wifisel__btn-eye i').className = 'fad fa-eye';
  selector.problemLine.textContent = '';
  win.classList.add(DETAIL_CLASS);
  const iconBox = win.querySelector('#wifisel__detail-icon');
  const nameLine = win.querySelector('#wifisel__detail-name');
  const chips = win.querySelector('#wifisel__chips');
  if (network) {
    selector.nameBox.style.display = 'none';
    iconBox.replaceChildren(makeElement('i', signalIcon(network.signal)));
    nameLine.textContent = network.ssid;
    const bandText = `${network.bands.join(' / ')} GHz`;
    chips.replaceChildren(
      detailChip('fad fa-signal', 'Signal', `${signalWord(network.signal)} · ${network.signal}%`),
      detailChip('fad fa-lock', 'Security', securityText(network.security)),
      detailChip('fad fa-broadcast-tower', 'Channel', String(network.channel)),
      detailChip('fad fa-wave-square', 'Band', bandText));
    let placeholder = 'Password';
    if (network.ssid === status.saved) {
      placeholder = 'Saved password';
    }
    selector.passwordBox.placeholder = placeholder;
    selector.passwordBox.focus();
  } else {
    selector.nameBox.style.display = '';
    iconBox.replaceChildren(makeElement('i', 'fad fa-plus-circle'));
    nameLine.textContent = 'Add network';
    chips.replaceChildren();
    selector.passwordBox.placeholder = 'Password';
    selector.nameBox.focus();
  }
  drawSelector(selector);
}

// Shows the list again in a network's page's place, the switch back on the Pi's mode.
function showList(selector) {
  selector.view = VIEW_LIST;
  selector.picked = null;
  selector.switchWanted = null;
  selector.nameBox.value = '';
  selector.passwordBox.value = '';
  selector.win.classList.remove(DETAIL_CLASS);
}

// A chip on a network's page: its icon and name over the value
// detailChip('fad fa-lock', 'Security', 'WPA2')
function detailChip(iconClass, name, value) {
  const chip = makeElement('div', 'wifisel__chip');
  const head = makeElement('span', 'wifisel__chip-name');
  head.append(makeElement('i', iconClass), document.createTextNode(` ${name}`));
  const valueText = makeElement('span', 'wifisel__chip-value');
  valueText.textContent = value;
  chip.append(head, valueText);
  return chip;
}

// Draws the window from what the Pi last reported: the card, the switch and its line,
// and the list; a network's page is drawn by showDetail().
function drawSelector(selector) {
  if (selector.closed) {
    return;
  }
  const win = selector.win;
  showSpinner(win.querySelector(`#${REFRESH_BUTTON.textId}`), win.querySelector(`#${REFRESH_BUTTON.spinnerId}`),
    selector.scanning);
  drawCard(selector);
  drawMode(selector);
  drawList(selector);
}

// the card: what the Pi is on now
function drawCard(selector) {
  const win = selector.win;
  const status = selector.status;
  let iconClass = 'fad fa-wifi';
  let mainText = 'Reading...';
  let subText = '';
  if (status && status.mode === MODE_CLIENT) {
    const current = selector.networks.find(network => network.inUse);
    mainText = status.saved;
    subText = 'Not connected';
    if (status.address) {
      subText = `Connected · ${status.address}`;
    }
    if (current) {
      iconClass = signalIcon(current.signal);
      subText = `${subText} · ${current.signal}%`;
    }
  } else if (status && status.mode === MODE_HOTSPOT) {
    iconClass = 'fad fa-broadcast-tower';
    mainText = `Hotspot "${status.hotspot}"`;
    subText = `Sharing at ${HOTSPOT_ADDRESS}`;
  } else if (status && status.mode === MODE_JOINING) {
    iconClass = 'fad fa-random';
    mainText = 'Switching networks...';
    subText = 'The Pi is joining a network';
  } else if (status && status.mode === MODE_OFF) {
    iconClass = 'fad fa-wifi-slash';
    mainText = 'Wi-Fi off';
    subText = 'This Pi\'s Wi-Fi is turned off';
  }
  win.querySelector('#wifisel__card-icon').replaceChildren(makeElement('i', iconClass));
  win.querySelector('#wifisel__card-main').textContent = mainText;
  win.querySelector('#wifisel__card-sub').textContent = subText;
}

// the switch, on for the hotspot, and the line under its name
function drawMode(selector) {
  const status = selector.status;
  let isOn = false;
  if (status) {
    isOn = status.mode === MODE_HOTSPOT;
  }
  if (selector.switchWanted !== null) {
    isOn = selector.switchWanted;
  }
  selector.modeSwitch.checkbox.checked = isOn;
  const canSwitch = modeCanSwitch(status) && !selector.busy;
  selector.win.querySelector('#wifisel__mode-slot').classList.toggle('is-locked', !canSwitch);
  let modeText = '';
  if (status && status.mode === MODE_HOTSPOT && selector.switchWanted === false) {
    modeText = `Joining a network stops "${status.hotspot}"`;
  } else if (status && status.mode === MODE_HOTSPOT) {
    modeText = `Sharing "${status.hotspot}" · pick a network below to join it`;
  } else if (status && status.mode === MODE_CLIENT) {
    modeText = 'Off: the Pi joins a network below';
  }
  selector.win.querySelector('#wifisel__mode-sub').textContent = modeText;
}

// The list: a line saying why it is empty (or how old a kept scan is), one row per
// network, strongest first, then Add network.
function drawList(selector) {
  const rows = [];
  const message = listMessage(selector);
  if (message.text !== '') {
    const messageLine = makeElement('div', `wifisel__message ${message.className}`.trim());
    messageLine.textContent = message.text;
    rows.push(messageLine);
  }
  selector.networks.forEach(network => rows.push(networkRow(selector, network)));
  const addRow = makeElement('div', 'wifisel__row wifisel__add');
  const plusIcon = makeElement('span', 'wifisel__icon');
  plusIcon.append(makeElement('i', 'fad fa-plus'));
  const addName = makeElement('span', 'wifisel__name');
  addName.textContent = 'Add network';
  addRow.append(plusIcon, addName);
  if (!selector.status || !modeCanSwitch(selector.status)) {
    addRow.classList.add('is-disabled');
  }
  rows.push(addRow);
  selector.win.querySelector('#wifisel__list').replaceChildren(...rows);
}

// The list's message line: { text, className }, text '' for none. A kept scan's age over
// its rows, the Pi's reason for no scan, Scanning..., Scan failed or No networks found.
function listMessage(selector) {
  const hasNetworks = selector.networks.length > 0;
  if (selector.scanTakenAt > 0 && hasNetworks) {
    return { text: `Scanned before the hotspot started, ${scanAgeText(selector.scanTakenAt)}`, className: 'is-note' };
  }
  if (selector.scanError !== '') {
    return { text: selector.scanError, className: '' };
  }
  if (hasNetworks) {
    return { text: '', className: '' };
  }
  if (selector.scanning) {
    return { text: 'Scanning...', className: '' };
  }
  if (selector.readFailed) {
    return { text: 'Scan failed', className: 'is-error' };
  }
  return { text: 'No networks found', className: '' };
}

// A network's row: its signal with a lock on a secured one, its name over a line
// (Connected, Saved, Secured, Open, or why the Pi cannot join it), then a chevron.
function networkRow(selector, network) {
  const status = selector.status;
  const row = makeElement('div', 'wifisel__row');
  row.dataset.ssid = network.ssid;
  const iconBox = makeElement('span', 'wifisel__icon');
  iconBox.append(makeElement('i', signalIcon(network.signal)));
  const isOpen = isOpenSecurity(network.security);
  if (!isOpen) {
    iconBox.append(makeElement('i', 'fas fa-lock wifisel__badge'));
  }
  const textBox = makeElement('span', 'wifisel__text');
  const nameLine = makeElement('span', 'wifisel__name');
  nameLine.textContent = network.ssid;
  let subText = 'Secured';
  if (isOpen) {
    subText = 'Open';
  }
  const inUse = network.inUse && status && status.mode === MODE_CLIENT;
  if (inUse) {
    row.classList.add('is-current');
    subText = 'Connected';
  } else if (network.blocker) {
    row.classList.add('is-disabled');
    subText = `${network.blocker}, the Pi cannot join`;
  } else if (status && network.ssid === status.saved) {
    subText = 'Saved';
  }
  if (!modeCanSwitch(status)) {
    row.classList.add('is-disabled');
  }
  const subLine = makeElement('span', 'wifisel__sub');
  subLine.textContent = subText;
  textBox.append(nameLine, subLine);
  const chevron = makeElement('span', 'wifisel__chev');
  chevron.append(makeElement('i', 'fas fa-chevron-right'));
  row.append(iconBox, textBox, chevron);
  return row;
}
