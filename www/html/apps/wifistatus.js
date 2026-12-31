// Automate - a Pi's network status and its top bar icon. The status is what netmode.sh's
// wifistatus prints (and wifilist before its scan), read through /api/svrcmd; the Wi-Fi
// selector (wifisel.js) reads the same lines. WiFiNavIcon, started by topnav.js on a Pi's
// page only, shows how the Pi is connected: an Ethernet connector on the wired LAN, or
// the Wi-Fi signal as one to three bars. It reads the status once as the page loads,
// and again only when pressed: the Ethernet connector opens a menu saying so, any other
// icon opens the Wi-Fi selector, whose reads redraw it.

import { makeElement } from '../core/utils.js';
import { apiURL, readEventStream } from '../core/api.js';
import { openDropdown, drawMenu } from '../core/dropdowns.js';

//// settings ////

const SVRCMD_ROUTE = 'api/svrcmd';
const STATUS_COMMAND = 'wifistatus';
// the signal at which the bars show three, and two
const SIGNAL_THREE_BARS = 67;
const SIGNAL_TWO_BARS = 34;
// how long the page-load read may take before the Pi counts as not answering
const NAV_READ_TIMEOUT_MS = 8000;
// the modes the Pi reports on its MODE line, and the links on its LINK line
export const MODE_CLIENT = 'client';
export const MODE_HOTSPOT = 'hotspot';
export const MODE_JOINING = 'joining';
export const MODE_OFF = 'off';
export const LINK_ETHERNET = 'ethernet';
// the Ethernet connector's menu row
const ETHERNET_TEXT = 'Ethernet connected.';

//// the Pi's lines ////

// Splits one line of the wifilist or wifistatus output into its fields, or null for a
// line it does not know. The name is the rest of a NET line, so it may hold '|'.
// 'MODE|hotspot' -> { kind: 'MODE', value: 'hotspot' }
// 'NET|*|78|WPA2|6|Pro|Net' ->
//   { kind: 'NET', inUse: true, signal: 78, security: 'WPA2', channel: 6, ssid: 'Pro|Net' }
export function parseWifiLine(line) {
  const fields = line.split('|');
  const kind = fields[0];
  const rest = fields.slice(1).join('|');
  if (kind === 'NET') {
    if (fields.length < 6) {
      return null;
    }
    return {
      kind: kind,
      inUse: fields[1] === '*',
      signal: numberOrZero(fields[2]),
      security: fields[3],
      channel: numberOrZero(fields[4]),
      ssid: fields.slice(5).join('|')
    };
  }
  if (kind === 'SCANAGE') {
    return { kind: kind, value: numberOrZero(rest) };
  }
  const textKinds = ['SAVED', 'ADDRESS', 'HOTSPOT', 'HOST', 'SIGNAL', 'LINK', 'MODE', 'SCANERR'];
  if (textKinds.includes(kind)) {
    return { kind: kind, value: rest };
  }
  return null;
}

// a field as a number, 0 when it is not one: '78' -> 78, '--' -> 0
function numberOrZero(text) {
  const value = Number(text);
  if (text === '' || isNaN(value)) {
    return 0;
  }
  return value;
}

// An empty status, filled line by line until its MODE line, which comes last. signal is
// null off a network.
export function emptyStatus() {
  return { saved: '', address: '', hotspot: '', host: '', signal: null, link: '', mode: null };
}

// Puts one parsed status line into a status; true once it was the MODE line.
// readStatusField(status, { kind: 'SIGNAL', value: '78' }) -> status.signal = 78
export function readStatusField(status, parsed) {
  const statusFields = { SAVED: 'saved', ADDRESS: 'address', HOTSPOT: 'hotspot', HOST: 'host',
    LINK: 'link', MODE: 'mode' };
  if (parsed.kind === 'SIGNAL') {
    status.signal = null;
    if (parsed.value !== '') {
      status.signal = numberOrZero(parsed.value);
    }
    return false;
  }
  const field = statusFields[parsed.kind];
  if (!field) {
    return false;
  }
  status[field] = parsed.value;
  return parsed.kind === 'MODE';
}

// A Pi command's /api/svrcmd stream, its output in ram/store/<command>.txt:
// wifiCommandURL('wifilist', '') -> /api/svrcmd?cmd=wifilist&out=wifilist&arg=
export function wifiCommandURL(command, commandArg) {
  return apiURL(SVRCMD_ROUTE, { cmd: command, out: command, arg: commandArg });
}

// Asks the Pi for its status once, quietly, as it may be away: the status, or null when
// it did not answer within timeoutMs. readWiFiStatus(8000) -> { mode: 'client', ... }
export async function readWiFiStatus(timeoutMs) {
  const status = emptyStatus();
  let statusRead = false;
  const abortController = new AbortController();
  const giveUp = setTimeout(() => abortController.abort(), timeoutMs);
  try {
    await readEventStream(wifiCommandURL(STATUS_COMMAND, ''), abortController.signal, (streamEvent) => {
      if (streamEvent.type === 'text') {
        const lines = streamEvent.text.split('\n');
        lines.forEach(line => {
          const parsed = parseWifiLine(line.trim());
          if (parsed && readStatusField(status, parsed)) {
            statusRead = true;
          }
        });
      }
      if (statusRead) {
        return true;
      }
      return streamEvent.type === 'done' || streamEvent.type === 'error';
    });
  } catch (error) {
    // away, or gone past timeoutMs
  }
  clearTimeout(giveUp);
  if (!statusRead) {
    return null;
  }
  return status;
}

// A signal's bars as a duotone icon, the bars it lacks faint: 80 -> 'fad fa-wifi'
export function signalIcon(signal) {
  if (signal >= SIGNAL_THREE_BARS) {
    return 'fad fa-wifi';
  }
  if (signal >= SIGNAL_TWO_BARS) {
    return 'fad fa-wifi-2';
  }
  return 'fad fa-wifi-1';
}

// The top bar's icon for a status: the Ethernet connector on the wired LAN, the bars on
// a Wi-Fi network, the hotspot's tower, or Wi-Fi crossed out while the Pi is on no
// network or did not answer (null).
// navIconClass({ link: 'wifi', mode: 'client', signal: 50, ... }) -> 'fad fa-wifi-2'
export function navIconClass(status) {
  if (status === null) {
    return 'fad fa-wifi-slash';
  }
  if (status.link === LINK_ETHERNET) {
    return 'fad fa-ethernet';
  }
  if (status.mode === MODE_HOTSPOT) {
    return 'fad fa-broadcast-tower';
  }
  if (status.mode === MODE_JOINING) {
    return 'fad fa-wifi';
  }
  if (status.mode === MODE_CLIENT && status.signal !== null) {
    return signalIcon(status.signal);
  }
  return 'fad fa-wifi-slash';
}

//// the top bar icon ////

// The Pi page's network icon in the top bar's right group.
// const icon = new WiFiNavIcon('wifi_anchor', 'wifi-menu', { openSelector });
// icon.activate() draws it and reads the status; icon.press() on a press. openSelector
// (onStatus) opens the Wi-Fi selector, which calls onStatus(status) with each status it
// reads, or onStatus(null) when the Pi did not answer.
export class WiFiNavIcon {

  // keeps the anchor's and menu's ids and what a press on the Wi-Fi icon does
  constructor(anchorId, menuId, actions) {
    this.anchorId = anchorId;
    this.menuId = menuId;
    this.openSelector = actions.openSelector;
    this.status = null;
    this.iconElement = null;
    this.spinnerElement = null;
    // bumped by every read and by destroy(), so a read that lands late is dropped
    this.readCount = 0;
  }

  // Draws the icon with the shared top bar spinner in its place, and reads the status.
  activate() {
    const anchor = document.getElementById(this.anchorId);
    if (!anchor) {
      return;
    }
    this.iconElement = makeElement('i', navIconClass(null));
    this.spinnerElement = makeElement('span', 'right-nav-spinner');
    anchor.replaceChildren(this.iconElement, this.spinnerElement);
    this.read();
  }

  // Reads the status once, the spinner standing in for the icon meanwhile.
  async read() {
    this.readCount += 1;
    const readNumber = this.readCount;
    this.showReading(true);
    const status = await readWiFiStatus(NAV_READ_TIMEOUT_MS);
    if (readNumber !== this.readCount) {
      return;
    }
    this.showStatus(status);
  }

  // shows the spinner in the icon's place, or the icon again
  showReading(reading) {
    if (!this.iconElement) {
      return;
    }
    let iconVisibility = '';
    let spinnerDisplay = 'none';
    if (reading) {
      iconVisibility = 'hidden';
      spinnerDisplay = 'inline-block';
    }
    this.iconElement.style.visibility = iconVisibility;
    this.spinnerElement.style.display = spinnerDisplay;
  }

  // Draws the icon for a status the page has read, or null when the Pi did not answer.
  showStatus(status) {
    if (!this.iconElement) {
      return;
    }
    this.status = status;
    this.iconElement.className = navIconClass(status);
    this.showReading(false);
  }

  // A press: on the wired LAN, a menu saying so; otherwise the Wi-Fi selector, whose
  // reads redraw the icon.
  press() {
    const onEthernet = this.status !== null && this.status.link === LINK_ETHERNET;
    if (onEthernet) {
      const shouldFill = openDropdown(this.menuId);
      if (shouldFill) {
        const ethernetRow = {
          kind: 'item',
          label: ETHERNET_TEXT
        };
        drawMenu([ethernetRow], this.menuId);
      }
      return;
    }
    this.readCount += 1;
    this.openSelector((status) => this.showStatus(status));
  }

  // drops a read still running, as the page goes
  destroy() {
    this.readCount += 1;
  }
}
