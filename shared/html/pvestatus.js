// Automate - Status window (Server > Options > Status): the Proxmox host's state. Under
// its title (STATUS, with the Proxmox mark), the mark in its own colours and PROXMOX VE
// on the left, and on the right the version and host, Healthy or what is wrong, the
// public and local addresses and the busiest process. Then six tiles, three to a row,
// as the UPS window's: CPU, Memory, Fans, CPU temp, Network and Uptime. A pressed tile
// grows from its place to fill the six tiles' area with its detail; its collapse button,
// Back or Escape shrinks it back, so Back leaves the window only from the tiles. Close,
// Back and Refresh under them.
// Everything comes from the host's pve-status.sh through GET /api/pve/status
// (nodeapi/pvestatus.js), read when the window opens and on Refresh only, Refresh's
// spinner turning while it reads. Until the first read lands, the UPS window's loading
// gauge stands in the tiles' place. Temperatures are read in °C and shown in °F.
// Loaded on demand by server.js; App.pveStatusWindow while open.

import { promptWindow, onButtons, gridButtonTemplate, closeButtonTemplate,
  showSpinner, apiURL, windowTitleTemplate, uptimeText, sizeText,
  cpuShortName } from './utils.js';
import { removeDropdowns, spinnerIds } from './dropdowns.js';
import { HttpError, reportError } from './error.js';

//// settings ////

const STATUS_ROUTE = 'api/pve/status';
const WINDOW_ID = 'pvestatus__prompt';
// the Proxmox mark as an icon (server.css .pve-logo), as the Status button shows it
const WINDOW_ICON = 'pve-logo';
const WINDOW_TITLE = 'Status';
const REFRESH_BUTTON = spinnerIds('pvestatus__refresh');
const TILE_ID_PREFIX = 'pvestatus__tile-';
const COLLAPSE_BUTTON_ID = 'pvestatus__collapse';

// The loading gauge, in the tiles' place until the first read lands (the UPS window's):
// the bar fills towards LOAD_WAIT_PERCENT while the host reads, a read of about
// LOAD_EXPECTED_MS filling two thirds of that, moved every LOAD_TICK_MS
const LOAD_WAIT_PERCENT = 90;
const LOAD_EXPECTED_MS = 1500;
const LOAD_TICK_MS = 200;
// a read still waiting this long says the host is slow
const LOAD_SLOW_MS = 5000;
// how long the full bar shows before the tiles take its place
const LOAD_DONE_MS = 400;
// each loading state's icon, word and line under the bar
const LOAD_STATES = {
  asking:  { icon: WINDOW_ICON, word: 'Loading', line: 'Asking Proxmox for its status' },
  slow:    { icon: 'fad fa-hourglass-half', word: 'Loading', line: 'Proxmox is slow to answer' },
  drawing: { icon: WINDOW_ICON, word: 'Loading', line: 'Drawing the status' },
  offline: { icon: 'fad fa-wifi-slash', word: 'No answer', line: 'Press Refresh to try again' }
};
// the bar's colour per state, for the ones not in the theme colour
const LOAD_BAR_CLASSES = {
  offline: 'is-failed'
};

// how long a tile takes to grow into the tiles' area, or shrink back into its place
const GROW_MS = 220;
// the tiles' area's corner, as a tile's (ups.css .ups__tile)
const TILE_RADIUS = '9px';

// memory this full or fuller draws its tile yellow
const MEMORY_WARN_PERCENT = 90;
// the CPU's high point in °C when coretemp gives none
const DEFAULT_TEMP_HIGH = 80;
// a link failure count past this draws the link's count yellow
const LINK_FAILURE_WARN = 2;
// shown in place of a reading the host does not give
const NO_VALUE = '--';
// the board sensors' names by their label, for the CPU temp tile's detail; any other
// shows its own label
const BOARD_SENSOR_NAMES = {
  SYSTIN: 'Board',
  CPUTIN: 'CPU socket',
  AUXTIN: 'Auxiliary',
  PECI: 'CPU (PECI)'
};

// The tiles, in order: each one's key, icon and name.
const TILES = [
  { key: 'cpu', icon: 'fad fa-microchip', name: 'CPU' },
  { key: 'memory', icon: 'fad fa-memory', name: 'Memory' },
  { key: 'fans', icon: 'fad fa-fan', name: 'Fans' },
  { key: 'temp', icon: 'fad fa-thermometer-half', name: 'CPU temp' },
  { key: 'network', icon: 'fad fa-network-wired', name: 'Network' },
  { key: 'uptime', icon: 'fad fa-clock', name: 'Uptime' }
];

// The Proxmox mark in its own colours: orange outside, light grey inside, for the hero.
const PROXMOX_MARK = `
  <svg class="pvestatus__mark" viewBox="0 0 100 84" aria-hidden="true">
    <path fill="#e57000" d="M0 0H19L43 42L19 84H0L24 42ZM100 0H81L57 42L81 84H100L76 42Z"/>
    <path fill="#e8e8e8" d="M26 0H40L50 14L60 0H74L50 34ZM26 84H40L50 70L60 84H74L50 50Z"/>
  </svg>`;

//// API ////

// Reads the status (nodeapi/pvestatus.js), or throws HttpError.
async function requestStatus() {
  const response = await fetch(apiURL(STATUS_ROUTE), { cache: 'no-store' });
  const answerText = await response.text();
  if (!response.ok) {
    throw new HttpError(response.status, answerText);
  }
  return JSON.parse(answerText);
}

//// text ////

// Text from the host as markup that shows it as it is: 'a<b' -> 'a&lt;b'
function escapeText(text) {
  const replacements = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  return String(text).replace(/[&<>"']/g, character => replacements[character]);
}

// a value from the host as escaped text, or NO_VALUE: (null) -> '--'
function valueText(value) {
  if (value === null || value === undefined) {
    return NO_VALUE;
  }
  return escapeText(value);
}

// a °C reading as whole °F: 47 -> 117
function fahrenheit(celsius) {
  const scaled = celsius * 9 / 5;
  const shifted = scaled + 32;
  return Math.round(shifted);
}

// a °C reading as text in °F, or NO_VALUE: 47 -> '117 °F'
function tempText(celsius) {
  if (celsius === null) {
    return NO_VALUE;
  }
  return `${fahrenheit(celsius)} °F`;
}

// a share as a whole percent, or null: (21.4, 31.2) -> 69
function percentOf(part, whole) {
  if (part === null || whole === null || whole === 0) {
    return null;
  }
  const share = part / whole;
  return Math.round(share * 100);
}

// a size in bytes as GB with one decimal, as the tiles show memory: 22977568768 -> '21.4'
function gigabytesText(bytes) {
  if (bytes === null) {
    return NO_VALUE;
  }
  const gigabytes = bytes / (1024 * 1024 * 1024);
  return gigabytes.toFixed(1);
}

// a link speed in Mb/s as text: 1000 -> '1 Gb/s', 100 -> '100 Mb/s'
function speedText(megabits) {
  if (megabits === null) {
    return NO_VALUE;
  }
  if (megabits >= 1000) {
    const gigabits = megabits / 1000;
    return `${gigabits} Gb/s`;
  }
  return `${megabits} Mb/s`;
}

// an epoch ms as a day and time: 'Sun Nov 30 16:22'
function dateTimeText(epochMs) {
  const when = new Date(epochMs);
  const dayText = when.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' }).replace(/,/g, '');
  const hours = String(when.getHours()).padStart(2, '0');
  const minutes = String(when.getMinutes()).padStart(2, '0');
  return `${dayText} ${hours}:${minutes}`;
}

// a process's name: its guest's, as 'xana (105)', or its command
function processName(process) {
  if (process.guestName !== null) {
    return `${escapeText(process.guestName)} (${process.guestId})`;
  }
  return valueText(process.command);
}

// what a process is, after its name: its command for a guest's, else its user
function processKind(process) {
  if (process.guestName !== null) {
    return valueText(process.command);
  }
  return valueText(process.user);
}

// a tone's text, a warning in yellow and a failure in red
function toneText(tone, text) {
  if (tone === 'ok') {
    return text;
  }
  return `<span class="pvestatus__${tone}">${text}</span>`;
}

// the class of a tile in a tone: 'warn' -> 'is-warn', 'ok' -> ''
function toneClass(tone) {
  if (tone === 'ok') {
    return '';
  }
  return `is-${tone}`;
}

//// readings ////

// The CPU package's temperature reading, or the hottest coretemp one, or null.
function packageTemp(status) {
  const coreTemps = status.temps.filter(temp => temp.chip !== null && temp.chip.startsWith('coretemp'));
  const packageReading = coreTemps.find(temp => temp.label !== null && temp.label.startsWith('Package'));
  if (packageReading) {
    return packageReading;
  }
  if (coreTemps.length === 0) {
    return null;
  }
  return coreTemps.reduce((hottest, temp) => (temp.value > hottest.value ? temp : hottest));
}

// the CPU cores' readings, 'Core 0' first
function coreTemps(status) {
  return status.temps.filter(temp => temp.chip !== null && temp.chip.startsWith('coretemp')
    && temp.label !== null && temp.label.startsWith('Core'));
}

// The status worked out for the tiles and the hero: each part's tone and what is wrong.
function statusSummary(status) {
  const memory = status.memory;
  let memoryPercent = null;
  if (memory !== null) {
    memoryPercent = percentOf(memory.used, memory.total);
  }
  const cpuTemp = packageTemp(status);
  let tempHigh = DEFAULT_TEMP_HIGH;
  if (cpuTemp !== null && cpuTemp.high !== null) {
    tempHigh = cpuTemp.high;
  }
  const links = status.network.links;
  const linksUp = links.filter(link => link.up).length;
  const stoppedFans = status.fans.filter(fan => fan.rpm === 0);
  const tempTone = cpuTemp !== null && cpuTemp.value >= tempHigh ? 'warn' : 'ok';
  const memoryTone = memoryPercent !== null && memoryPercent >= MEMORY_WARN_PERCENT ? 'warn' : 'ok';
  const linkTone = linksUp < links.length ? 'warn' : 'ok';
  const fanTone = stoppedFans.length > 0 ? 'warn' : 'ok';
  const problems = [];
  if (tempTone !== 'ok') {
    problems.push('CPU hot');
  }
  if (memoryTone !== 'ok') {
    problems.push('memory full');
  }
  if (linkTone !== 'ok') {
    const linksDown = links.length - linksUp;
    problems.push(`${linksDown} link${linksDown === 1 ? '' : 's'} down`);
  }
  if (fanTone !== 'ok') {
    problems.push(`${stoppedFans.length} fan${stoppedFans.length === 1 ? '' : 's'} stopped`);
  }
  let tone = 'ok';
  if (problems.length > 0) {
    tone = 'warn';
  }
  return { memoryPercent, cpuTemp, tempHigh, linksUp, stoppedFans, tempTone, memoryTone,
    linkTone, fanTone, problems, tone };
}

//// parts ////

// the UPS window's small bar, filled to a percent: 'plain' in the theme colour, 'ok'
// green, 'warn' yellow, 'fail' red. miniBarMarkup(72, 'warn')
function miniBarMarkup(percent, tone) {
  const barClasses = { plain: '', ok: 'is-good', warn: 'is-warn', fail: 'is-fail' };
  let filledPercent = 0;
  if (percent !== null) {
    filledPercent = Math.min(Math.max(percent, 0), 100);
  }
  return `<span class="ups__minibar ${barClasses[tone]}"><span style="width: ${filledPercent}%"></span></span>`;
}

// A temperature's bar: how far it is from 0 °C to its critical point (100 °C when the
// chip gives none), yellow from its high point.
function tempBarMarkup(reading, tempHigh) {
  let critical = 100;
  if (reading.crit !== null) {
    critical = reading.crit;
  }
  let tone = 'ok';
  if (reading.value >= tempHigh) {
    tone = 'warn';
  }
  return miniBarMarkup(percentOf(reading.value, critical), tone);
}

// one fact line of a detail: its name left, its value right, a line between two
function rowMarkup(name, value) {
  return `<div class="pvestatus__row"><span class="pvestatus__row-name">${name}</span><span class="pvestatus__row-value">${value}</span></div>`;
}

// a detail line with a bar between its name and its value
function barRowMarkup(name, bar, value) {
  return `<div class="pvestatus__row pvestatus__row--bar"><span class="pvestatus__row-name">${name}</span>${bar}<span class="pvestatus__row-value">${value}</span></div>`;
}

// a small heading over a group of lines
function headingMarkup(text) {
  return `<div class="pvestatus__head">${text}</div>`;
}

// a name with a dimmer note after it: 'xana (105) <dim>kvm</dim>'
function nameWithNote(name, note) {
  return `${name} <span class="pvestatus__dim">${note}</span>`;
}

// a chip: something before it (an indicator), a name and a value, for the cores and
// the links
function chipMarkup(lead, name, value, tone) {
  return `<div class="pvestatus__chip ${toneClass(tone)}">${lead}<span class="pvestatus__chip-name">${name}</span><span class="pvestatus__chip-value">${value}</span></div>`;
}

// the LAN Scanner's indicator in a tone, with a ! when it is not ok
function indicatorMarkup(tone, extraClass = '') {
  let mark = '';
  if (tone !== 'ok') {
    mark = '<i class="fas fa-exclamation"></i>';
  }
  return `<span class="ups__ind ups__ind--${tone} ${extraClass}">${mark}</span>`;
}

//// the tiles' faces ////

// A tile's face: { value, bar, sub, tone } for its key.
function tileFace(key, status, summary) {
  const cpu = status.cpu;
  const memory = status.memory;
  const host = status.host;
  switch (key) {
    case 'cpu': {
      if (cpu === null) {
        return { value: NO_VALUE, bar: miniBarMarkup(null, 'plain'), sub: NO_VALUE, tone: 'ok' };
      }
      let loadText = NO_VALUE;
      if (status.load !== null) {
        loadText = valueText(status.load[0]);
      }
      return {
        value: `${valueText(cpu.busy === null ? null : Math.round(cpu.busy))}%`,
        bar: miniBarMarkup(cpu.busy, 'plain'),
        sub: `${escapeText(cpuShortName(cpu.model || NO_VALUE))} · load ${loadText}`,
        tone: 'ok'
      };
    }
    case 'memory': {
      if (memory === null) {
        return { value: NO_VALUE, bar: miniBarMarkup(null, summary.memoryTone), sub: NO_VALUE, tone: 'ok' };
      }
      return {
        value: `${valueText(summary.memoryPercent)}%`,
        bar: miniBarMarkup(summary.memoryPercent, summary.memoryTone),
        sub: `${gigabytesText(memory.used)} of ${gigabytesText(memory.total)} GB`,
        tone: summary.memoryTone
      };
    }
    case 'fans':
      return fansFace(status, summary);
    case 'temp': {
      const reading = summary.cpuTemp;
      if (reading === null) {
        return { value: NO_VALUE, sub: NO_VALUE, tone: 'ok' };
      }
      const cores = coreTemps(status);
      let sub = escapeText(reading.label);
      if (cores.length > 0) {
        const hottest = cores.reduce((hot, core) => (core.value > hot.value ? core : hot));
        sub = `${escapeText(hottest.label)} ${tempText(hottest.value)}`;
      }
      return {
        value: tempText(reading.value),
        bar: tempBarMarkup(reading, summary.tempHigh),
        sub: sub,
        tone: summary.tempTone
      };
    }
    case 'network':
      return networkFace(status, summary);
    case 'uptime': {
      if (host === null) {
        return { value: NO_VALUE, sub: NO_VALUE, tone: 'ok' };
      }
      return {
        value: host.uptime === null ? NO_VALUE : uptimeText(host.uptime),
        sub: `kernel ${valueText(host.kernel)}`,
        tone: 'ok'
      };
    }
  }
  return { value: NO_VALUE, sub: NO_VALUE, tone: 'ok' };
}

// The Fans tile's face: the first fan's (the CPU fan's) rpm, then the rest's range or
// which fans have stopped.
function fansFace(status, summary) {
  const fans = status.fans;
  if (fans.length === 0) {
    return { value: NO_VALUE, sub: 'No fans read', tone: 'ok' };
  }
  const firstFan = fans[0];
  let value = NO_VALUE;
  if (firstFan.rpm !== null) {
    value = `${firstFan.rpm}<span class="pvestatus__unit">rpm</span>`;
  }
  let sub = escapeText(firstFan.name);
  const otherSpeeds = fans.slice(1).map(fan => fan.rpm).filter(rpm => rpm !== null && rpm > 0);
  if (otherSpeeds.length > 0) {
    const slowest = Math.min(...otherSpeeds);
    const fastest = Math.max(...otherSpeeds);
    let rangeText = `${slowest}–${fastest}`;
    if (slowest === fastest) {
      rangeText = String(slowest);
    }
    sub = `${sub} · ${otherSpeeds.length} more at ${rangeText}`;
  }
  if (summary.stoppedFans.length > 0) {
    sub = `${summary.stoppedFans.map(fan => escapeText(fan.name)).join(', ')} stopped`;
  }
  return { value: value, sub: sub, tone: summary.fanTone };
}

// The Network tile's face: the links up of all, a dot per link, the bond's speed.
function networkFace(status, summary) {
  const network = status.network;
  const links = network.links;
  if (links.length === 0) {
    return { value: NO_VALUE, sub: NO_VALUE, tone: 'ok' };
  }
  const dots = links.map(link => `<span class="pvestatus__link ${link.up ? 'is-up' : 'is-down'}"></span>`);
  const upSpeed = links.filter(link => link.up && link.speed !== null)
    .reduce((total, link) => total + link.speed, 0);
  let bondName = 'bond';
  if (network.bond !== null && network.bond.name !== null) {
    bondName = escapeText(network.bond.name);
  }
  return {
    value: `${summary.linksUp} / ${links.length}`,
    bar: `<span class="pvestatus__links">${dots.join('')}</span>`,
    sub: `${bondName} · ${speedText(upSpeed)}`,
    tone: summary.linkTone
  };
}

// A tile: the UPS window's, a button, with an expand mark in its corner.
function tileMarkup(tile, face) {
  let barMarkup = '';
  if (face.bar) {
    barMarkup = face.bar;
  }
  return `
    <button type="button" class="ups__tile pvestatus__tile ${toneClass(face.tone)}" id="${TILE_ID_PREFIX}${tile.key}">
      <span class="ups__tile-top"><i class="${tile.icon} ups__tile-icon"></i><span class="ups__tile-name">${tile.name}</span><i class="fas fa-expand-alt pvestatus__expand"></i></span>
      <span class="ups__tile-value">${face.value}</span>
      ${barMarkup}
      <span class="ups__tile-sub">${face.sub}</span>
    </button>`;
}

//// the tiles' details ////

// The CPU's detail: its model, cores, clock, load and time, then the busiest processes,
// each one's bar its share of the whole CPU.
function cpuDetail(status) {
  const cpu = status.cpu;
  if (cpu === null) {
    return rowMarkup('CPU', NO_VALUE);
  }
  let loadText = NO_VALUE;
  if (status.load !== null) {
    loadText = `${status.load.map(valueText).join(' · ')} ${nameWithNote('', '1 · 5 · 15 min')}`;
  }
  let clockText = NO_VALUE;
  if (cpu.mhz !== null) {
    clockText = `${(cpu.mhz / 1000).toFixed(1)} GHz`;
    if (cpu.maxMhz !== null) {
      clockText = `${clockText} of ${(cpu.maxMhz / 1000).toFixed(1)} GHz`;
    }
  }
  let threads = 1;
  if (cpu.threads !== null) {
    threads = cpu.threads;
  }
  const processRows = status.processes.cpu.map(process => {
    const wholeShare = process.cpu / threads;
    return barRowMarkup(nameWithNote(processName(process), processKind(process)),
      miniBarMarkup(wholeShare, 'plain'), `${valueText(process.cpu)}%`);
  });
  return `
    ${rowMarkup('Model', valueText(cpu.model))}
    ${rowMarkup('Cores', `${valueText(cpu.cores)} cores · ${valueText(cpu.threads)} threads`)}
    ${rowMarkup('Clock', clockText)}
    ${rowMarkup('Load', loadText)}
    ${rowMarkup('Time', `user ${valueText(cpu.user)}% · system ${valueText(cpu.system)}% · I/O wait ${valueText(cpu.iowait)}%`)}
    ${headingMarkup('Busiest processes')}
    ${processRows.join('')}`;
}

// The memory's detail: RAM in use, its parts, swap, then the processes holding most.
function memoryDetail(status, summary) {
  const memory = status.memory;
  if (memory === null) {
    return rowMarkup('Memory', NO_VALUE);
  }
  let usedText = `${gigabytesText(memory.used)} GB`;
  if (memory.arc !== null) {
    usedText = `${usedText} ${nameWithNote('', `ZFS ARC ${gigabytesText(memory.arc)} GB of it`)}`;
  }
  const swapPercent = percentOf(memory.swapUsed, memory.swapTotal);
  const processRows = status.processes.memory.map(process =>
    rowMarkup(nameWithNote(processName(process), processKind(process)),
      process.memory === null ? NO_VALUE : sizeText(process.memory)));
  return `
    ${barRowMarkup('RAM', miniBarMarkup(summary.memoryPercent, summary.memoryTone),
      toneText(summary.memoryTone, `${valueText(summary.memoryPercent)}%`))}
    ${rowMarkup('Used', usedText)}
    ${rowMarkup('Cache', `${gigabytesText(memory.cache)} GB`)}
    ${rowMarkup('Available', toneText(summary.memoryTone, `${gigabytesText(memory.available)} GB`))}
    ${rowMarkup('Free', `${gigabytesText(memory.free)} GB`)}
    ${barRowMarkup('Swap', miniBarMarkup(swapPercent, 'plain'),
      `${gigabytesText(memory.swapUsed)} of ${gigabytesText(memory.swapTotal)} GB`)}
    ${headingMarkup('Most memory')}
    ${processRows.join('')}`;
}

// The fans' detail: one line per fan, its bar its share of its most rpm.
function fansDetail(status) {
  if (status.fans.length === 0) {
    return rowMarkup('Fans', 'No fans read');
  }
  const fanRows = status.fans.map(fan => {
    if (fan.rpm === null) {
      return barRowMarkup(escapeText(fan.name), miniBarMarkup(null, 'plain'), toneText('warn', 'not found'));
    }
    if (fan.rpm === 0) {
      return barRowMarkup(escapeText(fan.name), miniBarMarkup(null, 'fail'), toneText('warn', 'stopped'));
    }
    return barRowMarkup(escapeText(fan.name), miniBarMarkup(percentOf(fan.rpm, fan.max), 'plain'), `${fan.rpm} rpm`);
  });
  return fanRows.join('');
}

// The CPU temperature's detail: the package with its bar, each core as a chip, the
// limits, then the board's sensors.
function tempDetail(status, summary) {
  const reading = summary.cpuTemp;
  if (reading === null) {
    return rowMarkup('CPU', NO_VALUE);
  }
  const coreChips = coreTemps(status).map(core => {
    let tone = 'ok';
    if (core.value >= summary.tempHigh) {
      tone = 'warn';
    }
    return chipMarkup('', escapeText(core.label), tempText(core.value), tone);
  });
  let limitsText = `high ${tempText(summary.tempHigh)}`;
  if (reading.crit !== null) {
    limitsText = `${limitsText} · critical ${tempText(reading.crit)}`;
  }
  const boardRows = status.temps
    .filter(temp => temp.chip === null || !temp.chip.startsWith('coretemp'))
    .map(temp => {
      const chipName = (temp.chip || '').split('-')[0];
      let name = escapeText(temp.label);
      if (BOARD_SENSOR_NAMES[temp.label]) {
        name = BOARD_SENSOR_NAMES[temp.label];
      }
      if (chipName === 'acpitz') {
        name = 'ACPI zone';
      }
      return rowMarkup(nameWithNote(name, escapeText(`${chipName} ${temp.label}`)), tempText(temp.value));
    });
  let boardMarkup = '';
  if (boardRows.length > 0) {
    boardMarkup = `${headingMarkup('Board')}${boardRows.join('')}`;
  }
  return `
    ${barRowMarkup(escapeText(reading.label), tempBarMarkup(reading, summary.tempHigh),
      toneText(summary.tempTone, tempText(reading.value)))}
    <div class="pvestatus__chips pvestatus__chips--3">${coreChips.join('')}</div>
    ${rowMarkup('Limits', limitsText)}
    ${boardMarkup}`;
}

// The network's detail: the bond, each link as a chip, their failures, the bridge's
// address, the public address and the bond's traffic.
function networkDetail(status, summary) {
  const network = status.network;
  const links = network.links;
  let bondText = NO_VALUE;
  let bondName = 'Bond';
  if (network.bond !== null) {
    bondName = valueText(network.bond.name);
    let modeText = valueText(network.bond.mode);
    if (network.bond.mode !== null && network.bond.mode.includes('802.3ad')) {
      modeText = '802.3ad';
    }
    const upSpeed = links.filter(link => link.up && link.speed !== null)
      .reduce((total, link) => total + link.speed, 0);
    bondText = `${modeText} · ${valueText(network.bond.hash)} · ${speedText(upSpeed)}`;
  }
  const linkChips = links.map(link => {
    const tone = link.up ? 'ok' : 'fail';
    let speed = speedText(link.speed);
    if (!link.up) {
      speed = 'no carrier';
    }
    return chipMarkup(indicatorMarkup(tone, 'pvestatus__chip-ind'), valueText(link.name), speed, tone);
  });
  const failureTexts = links.map(link => {
    let tone = 'ok';
    if (link.failures !== null && link.failures > LINK_FAILURE_WARN) {
      tone = 'warn';
    }
    return toneText(tone, `${valueText(link.name)} ${valueText(link.failures)}`);
  });
  let addressText = NO_VALUE;
  let addressName = 'Address';
  if (network.address !== null) {
    addressName = valueText(network.address.iface);
    addressText = valueText(network.address.cidr);
  }
  if (network.gateway !== null) {
    addressText = `${addressText} · gateway ${escapeText(network.gateway)}`;
  }
  let trafficText = NO_VALUE;
  let errorsText = NO_VALUE;
  const traffic = network.traffic;
  if (traffic !== null) {
    trafficText = `${sizeText(traffic.received)} in · ${sizeText(traffic.sent)} out`;
    errorsText = `${valueText(traffic.errors)} errors · ${valueText(traffic.dropped)} dropped`;
  }
  return `
    ${rowMarkup(bondName, bondText)}
    <div class="pvestatus__chips pvestatus__chips--2">${linkChips.join('')}</div>
    ${rowMarkup('Link failures', failureTexts.length > 0 ? failureTexts.join(' · ') : NO_VALUE)}
    ${rowMarkup(addressName, addressText)}
    ${rowMarkup('Public IP', valueText(network.publicIp))}
    ${rowMarkup('Traffic', trafficText)}
    ${rowMarkup('Errors', errorsText)}`;
}

// The uptime's detail: how long and since when, the host, the kernel, then the
// packages' versions.
function uptimeDetail(status) {
  const host = status.host;
  if (host === null) {
    return rowMarkup('Host', NO_VALUE);
  }
  let upText = NO_VALUE;
  if (host.uptime !== null) {
    upText = uptimeText(host.uptime);
    if (host.booted !== null) {
      upText = `${upText} · since ${dateTimeText(host.booted)}`;
    }
  }
  const packageRows = status.packages.map(pkg => rowMarkup(valueText(pkg.name), valueText(pkg.version)));
  return `
    ${rowMarkup('Up', upText)}
    ${rowMarkup('Host', valueText(host.name))}
    ${rowMarkup('Proxmox VE', valueText(host.version))}
    ${rowMarkup('Kernel', valueText(host.kernel))}
    ${headingMarkup('Versions')}
    ${packageRows.join('')}`;
}

// what a tile's detail head shows on its right, for its key
function detailSummary(key, status, summary) {
  const face = tileFace(key, status, summary);
  switch (key) {
    case 'memory':
      if (status.memory === null) {
        return NO_VALUE;
      }
      return `${gigabytesText(status.memory.used)} of ${gigabytesText(status.memory.total)} GB`;
    case 'fans': {
      const running = status.fans.filter(fan => fan.rpm !== null && fan.rpm > 0).length;
      return `${running} of ${status.fans.length} running`;
    }
    case 'network':
      return `${summary.linksUp} of ${status.network.links.length} links`;
  }
  return face.value;
}

// The open detail's markup for a tile: its head (icon, name, summary, collapse
// button), then its lines.
function detailMarkup(key, status, summary) {
  const tile = TILES.find(entry => entry.key === key);
  const details = {
    cpu: () => cpuDetail(status),
    memory: () => memoryDetail(status, summary),
    fans: () => fansDetail(status),
    temp: () => tempDetail(status, summary),
    network: () => networkDetail(status, summary),
    uptime: () => uptimeDetail(status)
  };
  return `
    <div class="pvestatus__detail-head">
      <i class="${tile.icon} ups__tile-icon"></i>
      <span class="pvestatus__detail-name">${tile.name}</span>
      <span class="pvestatus__detail-summary">${detailSummary(key, status, summary)}</span>
      <button type="button" class="pvestatus__collapse" id="${COLLAPSE_BUTTON_ID}" aria-label="Back to the tiles"><i class="fas fa-compress-alt"></i></button>
    </div>
    <div class="pvestatus__detail-body scroll-bar-style">${details[key]()}</div>`;
}

//// window ////

// Opens the window and starts reading the host. actions.onBack is its Back (server.js:
// the options window's main panel): openPveStatusWindow({ onBack }).
export function openPveStatusWindow(actions = {}) {
  if (App.pveStatusWindow) {
    return;
  }
  removeDropdowns();
  const win = promptWindow(WINDOW_ID, `
    ${windowTitleTemplate({ icon: WINDOW_ICON, text: WINDOW_TITLE })}
    <div class="pvestatus__hero">
      <div class="pvestatus__brand">
        ${PROXMOX_MARK}
        <div class="pvestatus__product">Proxmox VE</div>
      </div>
      <div class="pvestatus__facts" id="pvestatus__facts"></div>
    </div>
    <div class="ups__gauge" id="pvestatus__gauge">
      <div class="ups__gauge-head">
        <i id="pvestatus__gauge-icon"></i>
        <span class="ups__gauge-big" id="pvestatus__gauge-big"></span>
      </div>
      <div class="progress_grid"><div class="bar_progress" id="pvestatus__bar"></div></div>
      <div class="ups__gauge-small" id="pvestatus__gauge-small"></div>
    </div>
    <div class="pvestatus__tiles" id="pvestatus__tiles">
      <div class="pvestatus__tile-grid" id="pvestatus__tile-grid"></div>
      <div class="pvestatus__detail" id="pvestatus__detail" hidden></div>
    </div>
    <div class="ups__actions pvestatus__actions">
      ${closeButtonTemplate({ buttonId: 'pvestatus__close', onClose: () => closePveStatusWindow(), buttonClass: 'ups__action' })}
      ${gridButtonTemplate({ buttonId: 'pvestatus__back', icon: 'fad fa-arrow-left', buttonClass: 'ups__action' })}
      ${gridButtonTemplate({
        buttonId: 'pvestatus__refresh',
        icon: 'fad fa-sync-alt',
        buttonClass: 'ups__action',
        ...REFRESH_BUTTON,
        iconSpinner: true
      })}
    </div>
  `);
  const statusWin = {
    win: win,
    onBack: actions.onBack,
    facts: document.getElementById('pvestatus__facts'),
    gauge: document.getElementById('pvestatus__gauge'),
    tiles: document.getElementById('pvestatus__tiles'),
    tileGrid: document.getElementById('pvestatus__tile-grid'),
    detail: document.getElementById('pvestatus__detail'),
    // the gauge stands in the tiles' place (until the first read lands)
    gaugeShown: true,
    // the gauge's bar timer while a first read waits, and when that read began
    loadTimer: null,
    loadStarted: 0,
    refreshText: document.getElementById(REFRESH_BUTTON.textId),
    refreshSpinner: document.getElementById(REFRESH_BUTTON.spinnerId),
    // the last status read, or null
    status: null,
    // the key of the tile open over the others, or null
    openTile: null,
    reading: false,
    closed: false,
    // Escape shrinks an open tile back, while the window is open
    onKey: event => {
      if (event.key === 'Escape' && statusWin.openTile !== null) {
        closeTile(statusWin);
      }
    }
  };
  App.pveStatusWindow = statusWin;
  statusWin.tiles.style.display = 'none';
  onButtons(win, button => pressButton(statusWin, button));
  document.addEventListener('keydown', statusWin.onKey);
  readStatus(statusWin);
}

// Closes the window; a read under way lands nowhere.
export function closePveStatusWindow() {
  const statusWin = App.pveStatusWindow;
  if (!statusWin) {
    return;
  }
  App.pveStatusWindow = null;
  statusWin.closed = true;
  stopLoadTimer(statusWin);
  document.removeEventListener('keydown', statusWin.onKey);
  statusWin.win.remove();
}

// Reads the host and draws it, Refresh's spinner turning meanwhile; a press while it
// reads joins that read. Until a read lands the gauge follows it. A failed read is
// reported and leaves what was drawn.
async function readStatus(statusWin) {
  if (statusWin.reading) {
    return;
  }
  statusWin.reading = true;
  showSpinner(statusWin.refreshText, statusWin.refreshSpinner, true);
  if (statusWin.status === null) {
    startLoadTimer(statusWin);
  }
  try {
    statusWin.status = await requestStatus();
  } catch (error) {
    if (!statusWin.closed) {
      reportError("reading the host's status", error);
    }
  }
  statusWin.reading = false;
  if (statusWin.closed) {
    return;
  }
  stopLoadTimer(statusWin);
  showSpinner(statusWin.refreshText, statusWin.refreshSpinner, false);
  drawGaugeAfterRead(statusWin);
  drawWindow(statusWin);
}

//// loading gauge ////

// Draws the gauge: a LOAD_STATES state's icon, word and line, and the bar at a percent.
// drawGauge(statusWin, 'offline', 100)
function drawGauge(statusWin, stateName, percent) {
  const loadState = LOAD_STATES[stateName];
  let gaugeClass = 'ups__gauge';
  if (LOAD_BAR_CLASSES[stateName]) {
    gaugeClass = `${gaugeClass} ${LOAD_BAR_CLASSES[stateName]}`;
  }
  statusWin.gauge.className = gaugeClass;
  document.getElementById('pvestatus__gauge-icon').className = loadState.icon;
  document.getElementById('pvestatus__gauge-big').textContent = loadState.word;
  document.getElementById('pvestatus__gauge-small').textContent = loadState.line;
  document.getElementById('pvestatus__bar').style.width = `${percent}%`;
}

// The bar's percent while a read waits on the host, rising ever slower towards
// LOAD_WAIT_PERCENT: 0 ms -> 0, LOAD_EXPECTED_MS -> 57, 3 x that -> 86.
function waitingPercent(elapsedMs) {
  const expectedShare = elapsedMs / LOAD_EXPECTED_MS;
  const filledShare = 1 - Math.exp(-expectedShare);
  const percent = LOAD_WAIT_PERCENT * filledShare;
  return Math.round(percent);
}

// Starts the gauge on a read that will draw the first tiles: the bar from empty, moved
// every LOAD_TICK_MS, saying the host is slow once it has waited LOAD_SLOW_MS.
function startLoadTimer(statusWin) {
  stopLoadTimer(statusWin);
  statusWin.loadStarted = Date.now();
  drawGauge(statusWin, 'asking', 0);
  statusWin.loadTimer = setInterval(() => {
    const elapsedMs = Date.now() - statusWin.loadStarted;
    let stateName = 'asking';
    if (elapsedMs >= LOAD_SLOW_MS) {
      stateName = 'slow';
    }
    drawGauge(statusWin, stateName, waitingPercent(elapsedMs));
  }, LOAD_TICK_MS);
}

// stops moving the gauge's bar
function stopLoadTimer(statusWin) {
  clearInterval(statusWin.loadTimer);
  statusWin.loadTimer = null;
}

// After a read, while the gauge stands in the tiles' place: no answer (Refresh tries
// again), or the tiles drawing, the full bar showing LOAD_DONE_MS before they take its
// place.
function drawGaugeAfterRead(statusWin) {
  if (!statusWin.gaugeShown) {
    return;
  }
  if (statusWin.status === null) {
    drawGauge(statusWin, 'offline', 100);
    return;
  }
  drawGauge(statusWin, 'drawing', 100);
  statusWin.gaugeShown = false;
  setTimeout(() => {
    if (statusWin.closed) {
      return;
    }
    statusWin.gauge.style.display = 'none';
    statusWin.tiles.style.display = '';
  }, LOAD_DONE_MS);
}

//// drawing ////

// The hero's facts: the version and host, Healthy or what is wrong, the public and
// local addresses and the busiest process.
function factsMarkup(status, summary) {
  const host = status.host;
  let versionText = NO_VALUE;
  if (host !== null) {
    versionText = `${valueText(host.version)} · ${valueText(host.name)}`;
  }
  let stateText = 'Healthy';
  if (summary.problems.length > 0) {
    stateText = summary.problems.join(', ');
  }
  let localText = NO_VALUE;
  if (status.network.address !== null) {
    localText = valueText(status.network.address.cidr);
  }
  let busiestText = NO_VALUE;
  const busiest = status.processes.cpu[0];
  if (busiest) {
    busiestText = `${processName(busiest)} ${valueText(busiest.cpu)}%`;
  }
  return `
    <div class="pvestatus__version">${versionText}</div>
    <div class="pvestatus__state is-${summary.tone}">
      ${indicatorMarkup(summary.tone)}
      <span>${stateText}</span>
    </div>
    <div class="pvestatus__fact"><span>Public IP</span><span>${valueText(status.network.publicIp)}</span></div>
    <div class="pvestatus__fact"><span>Local IP</span><span>${localText}</span></div>
    <div class="pvestatus__fact"><span>Busiest</span><span>${busiestText}</span></div>`;
}

// Draws the last status: the hero's facts, the tiles, and the open tile's detail in
// place, keeping where it was scrolled to.
function drawWindow(statusWin) {
  const status = statusWin.status;
  if (status === null) {
    return;
  }
  const summary = statusSummary(status);
  statusWin.facts.innerHTML = factsMarkup(status, summary);
  const tilesMarkup = TILES.map(tile => tileMarkup(tile, tileFace(tile.key, status, summary)));
  statusWin.tileGrid.innerHTML = tilesMarkup.join('');
  if (statusWin.openTile !== null) {
    const oldBody = statusWin.detail.querySelector('.pvestatus__detail-body');
    let scrollTop = 0;
    if (oldBody) {
      scrollTop = oldBody.scrollTop;
    }
    fillDetail(statusWin, statusWin.openTile, summary);
    statusWin.detail.querySelector('.pvestatus__detail-body').scrollTop = scrollTop;
  }
}

// Fills the detail with a tile's lines, edged as the tile is.
function fillDetail(statusWin, key, summary) {
  const face = tileFace(key, statusWin.status, summary);
  statusWin.detail.className = `pvestatus__detail ${toneClass(face.tone)}`;
  statusWin.detail.innerHTML = detailMarkup(key, statusWin.status, summary);
}

//// opening a tile ////

// A tile's place in the tiles' area as clip-path insets, from which the detail grows:
// 'inset(134px 0px 0px 136px round 9px)'
function tileInset(statusWin, key) {
  const tile = document.getElementById(`${TILE_ID_PREFIX}${key}`);
  const areaWidth = statusWin.tiles.clientWidth;
  const areaHeight = statusWin.tiles.clientHeight;
  const top = tile.offsetTop;
  const left = tile.offsetLeft;
  const right = areaWidth - left - tile.offsetWidth;
  const bottom = areaHeight - top - tile.offsetHeight;
  return `inset(${top}px ${right}px ${bottom}px ${left}px round ${TILE_RADIUS})`;
}

// Opens a tile's detail over the tiles, growing it from the tile's place; the tiles are
// hidden under it once it has grown.
function openTile(statusWin, key) {
  if (statusWin.openTile !== null || statusWin.status === null) {
    return;
  }
  statusWin.openTile = key;
  fillDetail(statusWin, key, statusSummary(statusWin.status));
  statusWin.detail.hidden = false;
  const fullInset = `inset(0px 0px 0px 0px round ${TILE_RADIUS})`;
  const growing = statusWin.detail.animate([{ clipPath: tileInset(statusWin, key) }, { clipPath: fullInset }],
    { duration: GROW_MS, easing: 'cubic-bezier(.2, .7, .2, 1)' });
  const body = statusWin.detail.querySelector('.pvestatus__detail-body');
  const halfGrowMs = GROW_MS / 2;
  body.animate([{ opacity: 0 }, { opacity: 1 }], { duration: GROW_MS, delay: halfGrowMs, fill: 'backwards' });
  growing.finished.then(() => {
    if (statusWin.openTile === key) {
      statusWin.tiles.classList.add('is-expanded');
    }
  }).catch(() => {});
}

// Shrinks the open detail back into its tile's place, then hides it.
function closeTile(statusWin) {
  const key = statusWin.openTile;
  if (key === null) {
    return;
  }
  statusWin.openTile = null;
  statusWin.tiles.classList.remove('is-expanded');
  const fullInset = `inset(0px 0px 0px 0px round ${TILE_RADIUS})`;
  const halfGrowMs = GROW_MS / 2;
  const body = statusWin.detail.querySelector('.pvestatus__detail-body');
  body.animate([{ opacity: 1 }, { opacity: 0 }], { duration: halfGrowMs, fill: 'forwards' });
  const shrinking = statusWin.detail.animate([{ clipPath: fullInset }, { clipPath: tileInset(statusWin, key) }],
    { duration: GROW_MS, easing: 'cubic-bezier(.4, 0, .6, 1)' });
  shrinking.finished.then(() => {
    if (statusWin.openTile === null) {
      statusWin.detail.hidden = true;
      statusWin.detail.innerHTML = '';
    }
  }).catch(() => {});
}

// One handler for the window's buttons: a tile, the collapse button, Back and Refresh.
function pressButton(statusWin, button) {
  if (button.id.startsWith(TILE_ID_PREFIX)) {
    openTile(statusWin, button.id.slice(TILE_ID_PREFIX.length));
    return;
  }
  switch (button.id) {
    case COLLAPSE_BUTTON_ID:
      closeTile(statusWin);
      break;
    case 'pvestatus__back':
      if (statusWin.openTile !== null) {
        closeTile(statusWin);
        break;
      }
      closePveStatusWindow();
      if (statusWin.onBack) {
        statusWin.onBack();
      }
      break;
    case 'pvestatus__refresh':
      readStatus(statusWin);
      break;
  }
}
