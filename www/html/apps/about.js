// Automate - the About window, laid out as macOS's About This Mac: the logo, the page's
// name large under it and the author and release small and grey, over a box of
// this device's system details (OS, kernel, CPU, load, memory, uptime), read from
// /api/sysinfo: the automate server's on the server page, the Pi's on a Pi's. Close and
// Refresh under the box; Refresh reads the details again. Loaded on its first use by
// mainmenu.js: openAboutWindow() opens it, closeAboutWindow() takes it down.

import { uptimeText, sizeText, cpuShortName } from '../core/utils.js';
import { apiURL, requestJSON, singleFlight } from '../core/api.js';
import { promptWindow, gridButtonTemplate, closeButtonTemplate, windowTitleTemplate,
  registerListeners, showSpinner, EVEN_WINDOW_CLASS, TRIMMED_TEXT_CLASS,
  spinnerIds } from '../core/buttons.js';
import { reportError } from '../core/error.js';

const ABOUT_WIN_ID = 'about__prompt';
const ABOUT_CLOSE_ID = 'about__btn-close';
const ABOUT_REFRESH_ID = 'about__btn-refresh';
// the Refresh button's label and the spinner standing in for its icon while it reads
const ABOUT_REFRESH = spinnerIds('about__refresh');
const ABOUT_TITLE_ICON = 'fad fa-info';
// the window's title; the page's name stands large under the logo
const ABOUT_TITLE = 'About';
const ABOUT_AUTHOR = 'by Ben Provenzano III';
const MONTHS_PER_QUARTER = 3;

// the system details route (nodeapi/sysinfo.js)
const SYSINFO_ROUTE = 'api/sysinfo';
// a detail not read yet, or not answered
const EMPTY_VALUE = '--';
const VALUE_SEPARATOR = ' · ';
const LOAD_DECIMALS = 2;

// The box's rows, in order: each a name with its icon, and its value worked out from
// the /api/sysinfo answer by the function of the same key in ROW_VALUES.
const ABOUT_ROWS = [
  {
    key: 'os',
    icon: 'fab fa-linux',
    label: 'OS'
  },
  {
    key: 'kernel',
    icon: 'fad fa-code-branch',
    label: 'Kernel'
  },
  {
    key: 'cpu',
    icon: 'fad fa-microchip',
    label: 'CPU'
  },
  {
    key: 'load',
    icon: 'fad fa-tachometer-alt',
    label: 'Load'
  },
  {
    key: 'memory',
    icon: 'fad fa-memory',
    label: 'Memory'
  },
  {
    key: 'uptime',
    icon: 'fad fa-clock',
    label: 'Uptime'
  }
];

// the open window's parts, or null; a read that lands after its window closed is dropped
let aboutWindow = null;

// Opens the About window, unless already open, and reads the system details.
export function openAboutWindow() {
  if (aboutWindow) {
    return;
  }
  const promptElement = promptWindow(ABOUT_WIN_ID, aboutTemplate(), EVEN_WINDOW_CLASS);
  const values = {};
  ABOUT_ROWS.forEach(row => {
    values[row.key] = document.getElementById(rowValueId(row.key));
  });
  aboutWindow = {
    win: promptElement,
    values: values,
    refreshText: document.getElementById(ABOUT_REFRESH.textId),
    refreshSpinner: document.getElementById(ABOUT_REFRESH.spinnerId),
    // the read in flight, shared by a Refresh pressed meanwhile
    reading: null
  };
  readDetails(aboutWindow);
}

// Takes the About window down, if open.
export function closeAboutWindow() {
  if (!aboutWindow) {
    return;
  }
  aboutWindow.win.remove();
  aboutWindow = null;
}

//// drawing ////

// The release named for the quarter it is now: '2026.4 Release'
function releaseText() {
  const currentDate = new Date();
  const currentYear = currentDate.getFullYear();
  const monthNumber = currentDate.getMonth() + 1;
  const currentQuarter = Math.ceil(monthNumber / MONTHS_PER_QUARTER);
  return `${currentYear}.${currentQuarter} Release`;
}

// a row's value element's id: rowValueId('cpu') -> 'about__value-cpu'
function rowValueId(rowKey) {
  return `about__value-${rowKey}`;
}

// The box of details, every value EMPTY_VALUE until read; a line as the settings boxes
// draw theirs (.settings-box__head, main.css), its name on the left, its value right.
function detailsTemplate() {
  let rowsMarkup = '';
  ABOUT_ROWS.forEach(row => {
    rowsMarkup += `
      <div class="settings-box__head about__row">
        <span class="about__name"><i class="${row.icon}"></i>${row.label}</span>
        <span class="about__value" id="${rowValueId(row.key)}">${EMPTY_VALUE}</span>
      </div>`;
  });
  return `<div class="settings-box about__details">${rowsMarkup}
    </div>`;
}

// The window: its title, then the logo with the page's name large under it and the
// author and release small under that, the details, then Close and Refresh.
function aboutTemplate() {
  return `
    ${windowTitleTemplate({ icon: ABOUT_TITLE_ICON, text: ABOUT_TITLE })}
    <div class="about__hero">
      <img src="img/automate.png" id="about__img" />
      <div class="about__product ${TRIMMED_TEXT_CLASS}">${App.sysModel}</div>
      <div class="about__text ${TRIMMED_TEXT_CLASS}">${releaseText()}</div>
      <div class="about__text ${TRIMMED_TEXT_CLASS}">${ABOUT_AUTHOR}</div>
    </div>
    ${detailsTemplate()}
    <div class="popup-actions">
      ${closeButtonTemplate({
        buttonId: ABOUT_CLOSE_ID,
        onClose: () => closeAboutWindow(),
        buttonClass: 'about__button'
      })}
      ${gridButtonTemplate({
        buttonId: ABOUT_REFRESH_ID,
        icon: 'fad fa-sync-alt',
        ...ABOUT_REFRESH,
        iconSpinner: true,
        buttonClass: 'about__button'
      })}
    </div>`;
}
registerListeners({
  [ABOUT_REFRESH_ID]: () => {
    if (aboutWindow) {
      readDetails(aboutWindow);
    }
  }
});

//// the details ////

// Reads the details and fills the rows, the Refresh spinner turning meanwhile. A failed
// read is reported, leaving the values last read, and a press while it reads joins it.
async function readDetails(win) {
  showSpinner(win.refreshText, win.refreshSpinner, true);
  try {
    const systemInfo = await singleFlight(win, 'reading', () => fetchDetails());
    if (aboutWindow === win) {
      fillRows(win, systemInfo);
    }
  } catch (error) {
    if (aboutWindow === win) {
      reportError('reading the system details', error);
    }
  } finally {
    showSpinner(win.refreshText, win.refreshSpinner, false);
  }
}

// the /api/sysinfo answer, parsed; an error status throws HttpError
function fetchDetails() {
  return requestJSON(apiURL(SYSINFO_ROUTE));
}

// Sets each row's value, and its full text as the row's tooltip.
function fillRows(win, systemInfo) {
  ABOUT_ROWS.forEach(row => {
    const valueElement = win.values[row.key];
    let shown = { text: EMPTY_VALUE, full: '' };
    try {
      shown = ROW_VALUES[row.key](systemInfo);
    } catch (error) {
      // a field missing from the answer leaves its row empty
    }
    valueElement.textContent = shown.text || EMPTY_VALUE;
    valueElement.title = shown.full || '';
  });
}

// '2 cores', '1 core'
function coresText(cores) {
  if (cores === 1) {
    return '1 core';
  }
  return `${cores} cores`;
}

// Each row's value from the answer (nodeapi/sysinfo.js): { text, full }, full being the
// longer form shown as its tooltip.
const ROW_VALUES = {
  // 'Debian 13 (trixie)', from the distribution's first name, version and codename
  os: (systemInfo) => {
    const release = systemInfo.os;
    const firstName = release.name.split(' ')[0];
    let text = release.pretty || release.name;
    if (firstName && release.version) {
      text = `${firstName} ${release.version}`;
      if (release.codename) {
        text = `${text} (${release.codename})`;
      }
    }
    return { text: text, full: release.pretty };
  },
  // '6.14.11-4-pve'
  kernel: (systemInfo) => {
    const full = `${systemInfo.kernel} (${systemInfo.arch})`;
    return { text: systemInfo.kernel, full: full };
  },
  // 'i7-8700 · 2 cores', or '2 cores' when the device names no model
  cpu: (systemInfo) => {
    const cpu = systemInfo.cpu;
    const coresPart = coresText(cpu.cores);
    if (!cpu.model) {
      return { text: coresPart, full: coresPart };
    }
    const text = `${cpuShortName(cpu.model)}${VALUE_SEPARATOR}${coresPart}`;
    const full = `${cpu.model}${VALUE_SEPARATOR}${coresPart}`;
    return { text: text, full: full };
  },
  // '12% · 0.42': the CPU's use now, and the 1 minute load average
  load: (systemInfo) => {
    const loadAverages = systemInfo.load.map(average => average.toFixed(LOAD_DECIMALS));
    const text = `${systemInfo.cpu.percent}%${VALUE_SEPARATOR}${loadAverages[0]}`;
    const full = `CPU ${systemInfo.cpu.percent}%, load ${loadAverages.join(' ')}`;
    return { text: text, full: full };
  },
  // '612.0 MB of 2.0 GB'
  memory: (systemInfo) => {
    const memory = systemInfo.memory;
    const text = `${sizeText(memory.used)} of ${sizeText(memory.total)}`;
    return { text: text, full: `${text} used` };
  },
  // '12 d 4 h'
  uptime: (systemInfo) => {
    const text = uptimeText(systemInfo.uptime);
    return { text: text, full: `Up ${text}` };
  }
};
