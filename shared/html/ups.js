// Automate - UPS window (Server > Options > UPS): the APC UPS's state as the VMs
// window's tiles. A banner with the state (On Line, On Battery ...) and the LAN
// Scanner's indicator over six tiles, three to a row (Charge, Runtime, Load, Input,
// Output, Battery), then a line of the transfers to battery. Log swaps them for every
// reading apcaccess printed, in a Pico log box. Close, Back, Log and Refresh under them.
// Everything comes from the host's ups-status.sh through GET /api/ups/status
// (nodeapi/ups.js), read when the window opens and on Refresh only, Refresh's spinner
// turning while it reads. Until the first read lands, the VMs window's loading gauge
// stands in the tiles' place.
// Loaded on demand by server.js; App.upsWindow while open.

import { promptWindow, onButtons, gridButtonTemplate, closeButtonTemplate,
  showSpinner, apiURL, windowTitleTemplate, uptimeText } from './utils.js';
import { removeDropdowns, spinnerIds } from './dropdowns.js';
import { HttpError, reportError } from './error.js';

//// settings ////

const STATUS_ROUTE = 'api/ups/status';
const WINDOW_ID = 'ups__prompt';
const WINDOW_ICON = 'fad fa-car-battery';
const WINDOW_TITLE = 'UPS Battery';
const LOG_BOX_ID = 'ups__logbox';
const LOG_ON_CLASS = 'is-on';
const REFRESH_BUTTON = spinnerIds('ups__refresh');

// The loading gauge, in the tiles' place until the first read lands (the VMs window's):
// the bar fills towards LOAD_WAIT_PERCENT while the host reads the UPS, a read of about
// LOAD_EXPECTED_MS filling two thirds of that, moved every LOAD_TICK_MS
const LOAD_WAIT_PERCENT = 90;
const LOAD_EXPECTED_MS = 1500;
const LOAD_TICK_MS = 200;
// a read still waiting this long says apcupsd is slow (the host gives up at 10 s)
const LOAD_SLOW_MS = 5000;
// how long the full bar shows before the tiles take its place
const LOAD_DONE_MS = 400;
// each loading state's icon, word and line under the bar
const LOAD_STATES = {
  asking:  { icon: WINDOW_ICON, word: 'Loading', line: 'Asking apcupsd for the readings' },
  slow:    { icon: 'fad fa-hourglass-half', word: 'Loading', line: 'The UPS is slow to answer' },
  drawing: { icon: WINDOW_ICON, word: 'Loading', line: 'Drawing the readings' },
  offline: { icon: 'fad fa-wifi-slash', word: 'No answer', line: 'Press Refresh to try again' }
};
// the bar's colour per state, for the ones not in the theme colour
const LOAD_BAR_CLASSES = {
  offline: 'is-failed'
};

// The UPS's power in watts when it does not report NOMPOWER, for the load in watts: the
// Smart-UPS SC620 is 620 VA, 390 W
const NOMINAL_WATTS = 390;
// a load this high or over draws its tile yellow
const LOAD_WARN_PERCENT = 80;
// shown in place of a reading the UPS does not give
const NO_VALUE = '--';
// apcaccess pads its names to this width before the colon
const LOG_NAME_WIDTH = 9;
const DAY_MS = 86400000;
const DAYS_PER_MONTH = 30.44;

// The state the banner shows, by the STATUS words apcupsd reports, the first that
// matches: its word, icon and tone (ok green, warn yellow, fail red). A word not listed
// shows as it is, in yellow.
const STATE_LOOKS = [
  { flags: ['COMMLOST'], word: 'No Contact', icon: 'fad fa-unlink', tone: 'fail' },
  { flags: ['SHUTTING'], word: 'Shutting Down', icon: 'fad fa-power-off', tone: 'fail' },
  { flags: ['ONBATT', 'LOWBATT'], word: 'Low Battery', icon: 'fad fa-battery-quarter', tone: 'fail' },
  { flags: ['OVERLOAD'], word: 'Overload', icon: 'fad fa-exclamation-triangle', tone: 'fail' },
  { flags: ['ONBATT'], word: 'On Battery', icon: 'fad fa-car-battery', tone: 'warn' },
  { flags: ['REPLACEBATT'], word: 'Replace Battery', icon: 'fad fa-car-battery', tone: 'warn' },
  { flags: ['CAL'], word: 'Calibrating', icon: 'fad fa-car-battery', tone: 'warn' },
  { flags: ['ONLINE', 'CHARGING'], word: 'Charging', icon: 'fad fa-plug', tone: 'ok' },
  { flags: ['ONLINE'], word: 'On Line', icon: 'fad fa-plug', tone: 'ok' }
];
// the banner while apcaccess gave no reading
const NO_READING_LOOK = { word: 'No Reading', icon: 'fad fa-unlink', tone: 'fail' };
// the indicator's inside per tone: a ! on yellow and red, nothing on green
const INDICATOR_TEXT = {
  ok: '',
  warn: '<i class="fas fa-exclamation"></i>',
  fail: '<i class="fas fa-exclamation"></i>'
};

//// API ////

// Reads the status: { updated, error, fields, ups } (nodeapi/ups.js), or throws
// HttpError.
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

// a reading with its unit, or NO_VALUE: (120.9, 'V') -> '120.9 V'
function readingText(value, unit) {
  if (value === null || value === undefined) {
    return NO_VALUE;
  }
  return `${value}${unit}`;
}

// a whole number of seconds as minutes and seconds, or longer as uptimeText() has it:
// 0 -> '0 s', 194 -> '3 m 14 s', 9000 -> '2 h 30 m'
function durationText(seconds) {
  if (seconds === null) {
    return NO_VALUE;
  }
  const wholeSeconds = Math.round(seconds);
  if (wholeSeconds < 60) {
    return `${wholeSeconds} s`;
  }
  if (wholeSeconds >= 3600) {
    return uptimeText(wholeSeconds);
  }
  const minutes = Math.floor(wholeSeconds / 60);
  const restSeconds = wholeSeconds % 60;
  return `${minutes} m ${restSeconds} s`;
}

// how old something is from its epoch ms, in years and months: '2 y 10 mo', '5 mo'
function ageText(sinceMs, nowMs) {
  const ageDays = (nowMs - sinceMs) / DAY_MS;
  const ageMonths = Math.floor(ageDays / DAYS_PER_MONTH);
  const years = Math.floor(ageMonths / 12);
  const restMonths = ageMonths % 12;
  if (years === 0) {
    return `${restMonths} mo`;
  }
  if (restMonths === 0) {
    return `${years} y`;
  }
  return `${years} y ${restMonths} mo`;
}

// an epoch ms as the time of day: '20:34:35'
function clockText(epochMs) {
  const when = new Date(epochMs);
  const hours = String(when.getHours()).padStart(2, '0');
  const minutes = String(when.getMinutes()).padStart(2, '0');
  const seconds = String(when.getSeconds()).padStart(2, '0');
  return `${hours}:${minutes}:${seconds}`;
}

// The readings as apcaccess prints them, one per line: 'LINEV    : 120.9 Volts'
function logText(status) {
  if (status.error !== null) {
    return `apcaccess gave no reading:\n${status.error}`;
  }
  const lines = status.fields.map(([fieldName, fieldValue]) =>
    `${fieldName.padEnd(LOG_NAME_WIDTH)}: ${fieldValue}`);
  return lines.join('\n');
}

//// state ////

// the banner's look for a status: a STATE_LOOKS entry, or NO_READING_LOOK
function stateLook(status) {
  if (status.error !== null) {
    return NO_READING_LOOK;
  }
  const flags = status.ups.flags;
  const matchedLook = STATE_LOOKS.find(look => look.flags.every(flag => flags.includes(flag)));
  if (matchedLook) {
    return matchedLook;
  }
  let word = NO_VALUE;
  if (flags.length > 0) {
    word = flags.join(' ');
  }
  return { word: word, icon: WINDOW_ICON, tone: 'warn' };
}

// the battery icon for a charge: 100 -> full, 72 -> three quarters
function batteryIcon(charge) {
  if (charge === null || charge >= 88) {
    return 'fad fa-battery-full';
  }
  if (charge >= 63) {
    return 'fad fa-battery-three-quarters';
  }
  if (charge >= 38) {
    return 'fad fa-battery-half';
  }
  return 'fad fa-battery-quarter';
}

// the class of a tile in a tone: 'warn' -> 'is-warn', 'ok' -> ''
function toneClass(tone) {
  if (tone === 'ok') {
    return '';
  }
  return `is-${tone}`;
}

// whether a reading is at or under its shutdown point: (30, 35) -> true
function atOrUnder(reading, limit) {
  if (reading === null || limit === null) {
    return false;
  }
  return reading <= limit;
}

//// tiles ////

// one tile: its icon and name, its value large, an optional bar, and a line under it
// tileTemplate({ icon, name, value, bar, sub, tone })
function tileTemplate(tile) {
  let barMarkup = '';
  if (tile.bar) {
    barMarkup = tile.bar;
  }
  return `
    <div class="ups__tile ${toneClass(tile.tone)}">
      <div class="ups__tile-top"><i class="${tile.icon} ups__tile-icon"></i><span class="ups__tile-name">${tile.name}</span></div>
      <div class="ups__tile-value">${tile.value}</div>
      ${barMarkup}
      <div class="ups__tile-sub">${tile.sub}</div>
    </div>`;
}

// A small bar filled to a percent, in a tone: miniBarMarkup(72, 'warn')
function miniBarMarkup(percent, tone) {
  let filledPercent = 0;
  if (percent !== null) {
    filledPercent = Math.min(Math.max(percent, 0), 100);
  }
  return `<span class="ups__minibar ${toneClass(tone)}"><span style="width: ${filledPercent}%"></span></span>`;
}

// The input voltage on its transfer band, the low to the high transfer point: a mark at
// the reading, held at the band's ends, the band red while the input is outside it.
function bandMarkup(ups, inputOut) {
  if (ups.loTrans === null || ups.hiTrans === null || ups.lineV === null) {
    return miniBarMarkup(null, 'ok');
  }
  const bandSpan = ups.hiTrans - ups.loTrans;
  const heldVolts = Math.min(Math.max(ups.lineV, ups.loTrans), ups.hiTrans);
  const bandShare = (heldVolts - ups.loTrans) / bandSpan;
  const markPercent = Math.round(bandShare * 100);
  let bandClass = 'ups__band';
  if (inputOut) {
    bandClass = `${bandClass} is-out`;
  }
  return `<span class="${bandClass}"><span class="ups__band-mark" style="left: ${markPercent}%"></span></span>`;
}

// The six tiles' markup for a reading (see the top).
function tilesMarkup(ups, nowMs) {
  const onBattery = ups.flags.includes('ONBATT');
  const lowBattery = ups.flags.includes('LOWBATT');
  const overload = ups.flags.includes('OVERLOAD');
  const replaceBattery = ups.flags.includes('REPLACEBATT');

  let chargeTone = 'ok';
  if (onBattery) {
    chargeTone = 'warn';
  }
  if (lowBattery || atOrUnder(ups.charge, ups.minCharge)) {
    chargeTone = 'fail';
  }
  let chargeBarTone = 'good';
  if (chargeTone !== 'ok') {
    chargeBarTone = chargeTone;
  }

  let runtimeTone = 'ok';
  if (onBattery) {
    runtimeTone = 'warn';
  }
  if (atOrUnder(ups.timeLeft, ups.minTime)) {
    runtimeTone = 'fail';
  }

  let loadTone = 'ok';
  if (ups.load !== null && ups.load >= LOAD_WARN_PERCENT) {
    loadTone = 'warn';
  }
  if (overload || (ups.load !== null && ups.load >= 100)) {
    loadTone = 'fail';
  }
  let nominalWatts = NOMINAL_WATTS;
  if (ups.nomPower !== null) {
    nominalWatts = ups.nomPower;
  }
  let loadSub = `of ${nominalWatts} W`;
  if (ups.load !== null) {
    const loadShare = ups.load / 100;
    const loadWatts = Math.round(loadShare * nominalWatts);
    loadSub = `≈ ${loadWatts} W of ${nominalWatts} W`;
  }

  const belowBand = ups.lineV !== null && ups.loTrans !== null && ups.lineV < ups.loTrans;
  const aboveBand = ups.lineV !== null && ups.hiTrans !== null && ups.lineV > ups.hiTrans;
  const inputOut = belowBand || aboveBand;
  let inputTone = 'ok';
  if (onBattery || inputOut) {
    inputTone = 'warn';
  }
  let bandText = NO_VALUE;
  if (ups.loTrans !== null && ups.hiTrans !== null) {
    bandText = `${ups.loTrans} – ${ups.hiTrans} V`;
  }

  let batteryTone = 'ok';
  let batterySub = NO_VALUE;
  if (ups.battDate !== null) {
    batterySub = `${ageText(ups.battDate, nowMs)} old`;
  }
  if (replaceBattery) {
    batteryTone = 'warn';
    batterySub = 'Replace battery';
  }

  let chargeSub = NO_VALUE;
  if (ups.minCharge !== null) {
    chargeSub = `shuts down at ${ups.minCharge}%`;
  }
  let runtimeSub = NO_VALUE;
  if (ups.minTime !== null) {
    runtimeSub = `or at ${ups.minTime} min left`;
  }
  let outputSub = NO_VALUE;
  if (ups.lineFreq !== null) {
    outputSub = `${ups.lineFreq} Hz`;
  }
  let timeLeftText = NO_VALUE;
  if (ups.timeLeft !== null) {
    timeLeftText = `${Math.round(ups.timeLeft)} min`;
  }

  return [
    tileTemplate({ icon: batteryIcon(ups.charge), name: 'Charge', value: readingText(ups.charge, '%'),
      bar: miniBarMarkup(ups.charge, chargeBarTone), sub: chargeSub, tone: chargeTone }),
    tileTemplate({ icon: 'fad fa-hourglass-half', name: 'Runtime', value: timeLeftText,
      sub: runtimeSub, tone: runtimeTone }),
    tileTemplate({ icon: 'fad fa-tachometer-alt', name: 'Load', value: readingText(ups.load, '%'),
      bar: miniBarMarkup(ups.load, loadTone), sub: loadSub, tone: loadTone }),
    tileTemplate({ icon: 'fad fa-plug', name: 'Input', value: readingText(ups.lineV, ' V'),
      bar: bandMarkup(ups, inputOut), sub: bandText, tone: inputTone }),
    tileTemplate({ icon: 'fad fa-outlet', name: 'Output', value: readingText(ups.outputV, ' V'),
      sub: outputSub, tone: 'ok' }),
    tileTemplate({ icon: 'fad fa-car-battery', name: 'Battery', value: readingText(ups.battV, ' V'),
      sub: batterySub, tone: batteryTone })
  ].join('');
}

// The transfers' line: how many and how long on battery, then why the last one was.
function transfersMarkup(ups) {
  let transferCount = NO_VALUE;
  if (ups.transfers !== null) {
    transferCount = String(ups.transfers);
  }
  let transferWord = 'transfers';
  if (ups.transfers === 1) {
    transferWord = 'transfer';
  }
  let lastTransfer = NO_VALUE;
  if (ups.lastTransfer !== null) {
    lastTransfer = escapeText(ups.lastTransfer);
  }
  const onBatteryText = durationText(ups.onBattery);
  return `<span class="ups__foot-text">${transferCount} ${transferWord} · ${onBatteryText} on battery<br><span class="ups__foot-sub">Last: ${lastTransfer}</span></span>`;
}

//// window ////

// Opens the window and starts reading the UPS. actions.onBack is its Back (server.js:
// the options window's main panel): openUpsWindow({ onBack }).
export function openUpsWindow(actions = {}) {
  if (App.upsWindow) {
    return;
  }
  removeDropdowns();
  const win = promptWindow(WINDOW_ID, `
    ${windowTitleTemplate({ icon: WINDOW_ICON, text: WINDOW_TITLE })}
    <div class="ups__gauge" id="ups__gauge">
      <div class="ups__gauge-head">
        <i id="ups__gauge-icon"></i>
        <span class="ups__gauge-big" id="ups__gauge-big"></span>
      </div>
      <div class="progress_grid"><div class="bar_progress" id="ups__bar"></div></div>
      <div class="ups__gauge-small" id="ups__gauge-small"></div>
    </div>
    <div class="ups__body" id="ups__body">
      <div class="ups__readings" id="ups__readings">
        <div class="ups__banner" id="ups__banner">
          <span class="ups__ind" id="ups__ind"></span>
          <div class="ups__banner-text">
            <span class="ups__banner-word" id="ups__banner-word"></span>
            <span class="ups__banner-sub" id="ups__banner-sub"></span>
          </div>
          <span class="ups__banner-time" id="ups__banner-time"></span>
        </div>
        <div class="ups__tiles" id="ups__tiles"></div>
        <div class="ups__foot" id="ups__foot">
          <i class="fad fa-exchange"></i>
          <span id="ups__foot-text"></span>
        </div>
      </div>
      <div class="popup-ctn ups__logwrap" id="ups__logwrap">
        <textarea readonly spellcheck="false" class="pico-logbox scroll-bar-style ups__logbox" id="${LOG_BOX_ID}"></textarea>
      </div>
    </div>
    <div class="ups__actions">
      ${closeButtonTemplate({ buttonId: 'ups__close', onClose: () => closeUpsWindow(), buttonClass: 'ups__action' })}
      ${gridButtonTemplate({ buttonId: 'ups__back', icon: 'fad fa-arrow-left', buttonClass: 'ups__action' })}
      ${gridButtonTemplate({ buttonId: 'ups__log', icon: 'fad fa-terminal', buttonClass: 'ups__action' })}
      ${gridButtonTemplate({
        buttonId: 'ups__refresh',
        icon: 'fad fa-sync-alt',
        buttonClass: 'ups__action',
        ...REFRESH_BUTTON,
        iconSpinner: true
      })}
    </div>
  `);
  const upsWin = {
    win: win,
    onBack: actions.onBack,
    body: document.getElementById('ups__body'),
    readings: document.getElementById('ups__readings'),
    logWrap: document.getElementById('ups__logwrap'),
    logBox: document.getElementById(LOG_BOX_ID),
    logButton: document.getElementById('ups__log'),
    gauge: document.getElementById('ups__gauge'),
    // the gauge stands in the readings' place (until the first read lands)
    gaugeShown: true,
    // the gauge's bar timer while a first read waits, and when that read began
    loadTimer: null,
    loadStarted: 0,
    refreshText: document.getElementById(REFRESH_BUTTON.textId),
    refreshSpinner: document.getElementById(REFRESH_BUTTON.spinnerId),
    // the last status read, or null
    status: null,
    // the readings as apcaccess prints them are shown in the tiles' place
    showLog: false,
    reading: false,
    closed: false
  };
  App.upsWindow = upsWin;
  upsWin.body.style.display = 'none';
  upsWin.logWrap.style.display = 'none';
  onButtons(win, button => pressButton(upsWin, button));
  readStatus(upsWin);
}

// Closes the window; a read under way lands nowhere.
export function closeUpsWindow() {
  const upsWin = App.upsWindow;
  if (!upsWin) {
    return;
  }
  App.upsWindow = null;
  upsWin.closed = true;
  stopLoadTimer(upsWin);
  upsWin.win.remove();
}

// Reads the UPS and draws it, Refresh's spinner turning meanwhile; a press while it
// reads joins that read. Until a read lands the gauge follows it. A failed read is
// reported and leaves what was drawn.
async function readStatus(upsWin) {
  if (upsWin.reading) {
    return;
  }
  upsWin.reading = true;
  showSpinner(upsWin.refreshText, upsWin.refreshSpinner, true);
  if (upsWin.status === null) {
    startLoadTimer(upsWin);
  }
  try {
    upsWin.status = await requestStatus();
  } catch (error) {
    if (!upsWin.closed) {
      reportError('reading the UPS', error);
    }
  }
  upsWin.reading = false;
  if (upsWin.closed) {
    return;
  }
  stopLoadTimer(upsWin);
  showSpinner(upsWin.refreshText, upsWin.refreshSpinner, false);
  drawGaugeAfterRead(upsWin);
  drawWindow(upsWin);
}

//// loading gauge ////

// Draws the gauge: a LOAD_STATES state's icon, word and line, and the bar at a percent.
// drawGauge(upsWin, 'offline', 100)
function drawGauge(upsWin, stateName, percent) {
  const loadState = LOAD_STATES[stateName];
  const line = loadState.line;
  let gaugeClass = 'ups__gauge';
  if (LOAD_BAR_CLASSES[stateName]) {
    gaugeClass = `${gaugeClass} ${LOAD_BAR_CLASSES[stateName]}`;
  }
  upsWin.gauge.className = gaugeClass;
  document.getElementById('ups__gauge-icon').className = loadState.icon;
  document.getElementById('ups__gauge-big').textContent = loadState.word;
  document.getElementById('ups__gauge-small').textContent = line;
  document.getElementById('ups__bar').style.width = `${percent}%`;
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
// every LOAD_TICK_MS, saying the UPS is slow once it has waited LOAD_SLOW_MS.
function startLoadTimer(upsWin) {
  stopLoadTimer(upsWin);
  upsWin.loadStarted = Date.now();
  drawGauge(upsWin, 'asking', 0);
  upsWin.loadTimer = setInterval(() => {
    const elapsedMs = Date.now() - upsWin.loadStarted;
    let stateName = 'asking';
    if (elapsedMs >= LOAD_SLOW_MS) {
      stateName = 'slow';
    }
    drawGauge(upsWin, stateName, waitingPercent(elapsedMs));
  }, LOAD_TICK_MS);
}

// stops moving the gauge's bar
function stopLoadTimer(upsWin) {
  clearInterval(upsWin.loadTimer);
  upsWin.loadTimer = null;
}

// After a read, while the gauge stands in the readings' place: no answer (Refresh tries
// again), or the readings drawing, the full bar showing LOAD_DONE_MS
// before they take its place.
function drawGaugeAfterRead(upsWin) {
  if (!upsWin.gaugeShown) {
    return;
  }
  if (upsWin.status === null) {
    drawGauge(upsWin, 'offline', 100);
    return;
  }
  drawGauge(upsWin, 'drawing', 100);
  upsWin.gaugeShown = false;
  setTimeout(() => {
    if (upsWin.closed) {
      return;
    }
    upsWin.gauge.style.display = 'none';
    upsWin.body.style.display = '';
  }, LOAD_DONE_MS);
}

//// drawing ////

// Draws the last status: the banner, and the tiles and transfers' line, or with no
// reading only the banner saying why; the log box when Log is on.
function drawWindow(upsWin) {
  const status = upsWin.status;
  if (status === null) {
    return;
  }
  const look = stateLook(status);
  const banner = document.getElementById('ups__banner');
  banner.className = `ups__banner ${toneClass(look.tone)}`;
  const indicator = document.getElementById('ups__ind');
  indicator.className = `ups__ind ups__ind--${look.tone}`;
  indicator.innerHTML = INDICATOR_TEXT[look.tone];
  document.getElementById('ups__banner-word').textContent = look.word;
  document.getElementById('ups__banner-time').textContent = clockText(status.updated);
  const bannerSub = document.getElementById('ups__banner-sub');
  const tiles = document.getElementById('ups__tiles');
  const foot = document.getElementById('ups__foot');
  if (status.error !== null) {
    bannerSub.textContent = status.error;
    tiles.style.display = 'none';
    foot.style.display = 'none';
  } else {
    const ups = status.ups;
    const nameParts = [ups.model, ups.name].filter(part => part !== null);
    bannerSub.textContent = nameParts.join(' · ');
    tiles.innerHTML = tilesMarkup(ups, status.updated);
    document.getElementById('ups__foot-text').innerHTML = transfersMarkup(ups);
    tiles.style.display = '';
    foot.style.display = '';
  }
  drawLog(upsWin);
}

// Shows the readings as apcaccess prints them in the readings' place while Log is on,
// the box as tall as the readings were, so the window keeps its size; Log lit
// meanwhile. The box keeps its scroll across reads.
function drawLog(upsWin) {
  upsWin.logButton.classList.toggle(LOG_ON_CLASS, upsWin.showLog);
  upsWin.logButton.setAttribute('aria-pressed', String(upsWin.showLog));
  if (!upsWin.showLog) {
    upsWin.logWrap.style.display = 'none';
    upsWin.readings.style.display = '';
    return;
  }
  if (upsWin.readings.style.display !== 'none') {
    const readingsHeight = upsWin.readings.getBoundingClientRect().height;
    if (readingsHeight > 0) {
      upsWin.logWrap.style.height = `${Math.round(readingsHeight)}px`;
    }
  }
  upsWin.readings.style.display = 'none';
  upsWin.logWrap.style.display = '';
  if (upsWin.status !== null) {
    const scrollTop = upsWin.logBox.scrollTop;
    upsWin.logBox.value = logText(upsWin.status);
    upsWin.logBox.scrollTop = scrollTop;
  }
}

// One handler for the window's buttons: Back, Log and Refresh.
function pressButton(upsWin, button) {
  switch (button.id) {
    case 'ups__back':
      closeUpsWindow();
      if (upsWin.onBack) {
        upsWin.onBack();
      }
      break;
    case 'ups__log':
      upsWin.showLog = !upsWin.showLog;
      drawLog(upsWin);
      break;
    case 'ups__refresh':
      readStatus(upsWin);
      break;
  }
}
