// Automate - the windows: the window stack every window and floating menu is layered by,
// and the window kit the server windows (VMs, UPS, Disks, Status) are built from.
//
// The window stack. Every window and floating menu on the page is given its z-index
// here, in the order it was shown: the newest one shown is on top, so a window opened
// from another (the colour prompt from the bed window, the bookmark edit window from the
// bookmarks menu) always covers it, and none is ever left underneath. While any window is
// shown, <body> has the window-active class, which dims the main grid (groups.css). The
// message and volume popups (.popup-alert) are not in the stack: they stand above it at
// --popup-z (main.css). Nothing has to tell the stack a window opened: it watches the
// page and notices a window added, removed, shown or hidden by its own style or class
// (display, a class, the hidden attribute). A new window takes part by having one of the
// classes in WINDOW_SELECTOR (a promptWindow() is a .prompt_win). main.js calls
// installWindowStack() once the page is drawn.
//
// The window kit. serverStatusWindow() opens a window built as title / loading gauge /
// body / Close-Back-Refresh row (windows.css), owns its read-and-draw cycle (a press
// while it reads joins that read; until the first read lands the gauge follows it) and
// the window's close. loadStates() builds the gauge's standard states. Each window
// describes itself (its markup, read and draw) and keeps its own drawing to itself.
// by Ben Provenzano III

import { promptWindow, onButtons, gridButtonTemplate, closeButtonTemplate, showSpinner,
  windowTitleTemplate, spinnerIds } from './buttons.js';
import { removeDropdowns } from './dropdowns.js';
import { LoadGauge, loadGaugeTemplate } from './loadgauge.js';
import { reportError } from './error.js';


//// the window stack ////

// what is a window: the prompt windows, the camera window and the colour prompt
const WINDOW_SELECTOR = '.prompt_win, .popup-win, #color-popup';
// a dropdown menu outside a window floats over the page as a window does, but dims
// nothing; a menu inside a window is layered by that window's own rules
const MENU_SELECTOR = '.dd-content';
const STACK_SELECTOR = `${WINDOW_SELECTOR}, ${MENU_SELECTOR}`;
// on <body> while a window is shown
const WINDOW_ACTIVE_CLASS = 'window-active';
// the lowest z-index the stack gives, from :root in main.css
const BASE_Z_PROPERTY = '--stack-base-z';
const DEFAULT_BASE_Z = 1000;
// the attributes that show or hide an element
const WATCHED_ATTRIBUTES = ['style', 'class', 'hidden'];

// the shown windows and menus, bottom first
let stackOrder = [];
let stackObserver = null;
let baseZ = DEFAULT_BASE_Z;

// Is this element layered by the stack: a window or a menu, and not inside a window,
// whose own stacking context layers what it holds.
function isStackMember(element) {
  const parent = element.parentElement;
  const insideWindow = parent !== null && parent.closest(WINDOW_SELECTOR) !== null;
  return !insideWindow;
}

// is the element on screen: in the page and drawn (no display: none on it or above it);
// one taken out of the page has no boxes either
function isShown(element) {
  const boxCount = element.getClientRects().length;
  return boxCount > 0;
}

// The stack members shown now, in page order.
function shownMembers() {
  const candidates = Array.from(document.querySelectorAll(STACK_SELECTOR));
  return candidates.filter(element => isStackMember(element) && isShown(element));
}

// Brings the stack up to date: those still shown keep their order, those shown since
// go on top (in page order when several came at once), those gone hand back their
// own z-index, and each member is numbered up from the base, its z-index written only
// when it changes, so an unchanged stack writes nothing:
// [optionsWindow, outputWindow] -> z-index 1000, 1001
function refreshStack() {
  const shown = shownMembers();
  const stillShown = stackOrder.filter(element => shown.includes(element));
  const newlyShown = shown.filter(element => !stackOrder.includes(element));
  const gone = stackOrder.filter(element => !shown.includes(element));
  gone.forEach(element => {
    element.style.zIndex = '';
  });
  stackOrder = stillShown.concat(newlyShown);
  stackOrder.forEach((element, stackIndex) => {
    const zText = String(baseZ + stackIndex);
    if (element.style.zIndex !== zText) {
      element.style.zIndex = zText;
    }
  });
  // a menu alone dims nothing
  const windowShown = stackOrder.some(element => element.matches(WINDOW_SELECTOR));
  document.body.classList.toggle(WINDOW_ACTIVE_CLASS, windowShown);
}

// does an added or removed node hold a stack member (or is one)
function nodesHoldMember(nodeList) {
  for (const node of nodeList) {
    if (node.nodeType !== Node.ELEMENT_NODE) {
      continue;
    }
    if (node.matches(STACK_SELECTOR) || node.querySelector(STACK_SELECTOR)) {
      return true;
    }
  }
  return false;
}

// Could this change have shown or hidden a stack member. Most changes on the page
// (a slider dragged, a row redrawn, a spinner) touch none, and cost only this test.
function recordTouchesStack(record) {
  if (record.type === 'attributes') {
    return record.target.matches(STACK_SELECTOR);
  }
  const added = nodesHoldMember(record.addedNodes);
  const removed = nodesHoldMember(record.removedNodes);
  return added || removed;
}

// The observer's callback: runs once per batch of changes, before the page is painted,
// so a window is never drawn without its place in the stack.
function onPageChanged(records) {
  const touched = records.some(recordTouchesStack);
  if (!touched) {
    return;
  }
  refreshStack();
  // drop the records of the stack's own z-index and class writes
  stackObserver.takeRecords();
}

// reads the stack's base z-index from :root, so main.css holds the layer numbers
function readBaseZ() {
  const rootStyle = getComputedStyle(document.documentElement);
  const baseText = rootStyle.getPropertyValue(BASE_Z_PROPERTY).trim();
  const parsedBase = parseInt(baseText, 10);
  if (Number.isFinite(parsedBase)) {
    return parsedBase;
  }
  return DEFAULT_BASE_Z;
}

// Starts the stack: called once from main.js after the page's markup is in place.
export function installWindowStack() {
  if (stackObserver) {
    return;
  }
  baseZ = readBaseZ();
  stackObserver = new MutationObserver(onPageChanged);
  stackObserver.observe(document.body, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: WATCHED_ATTRIBUTES
  });
  refreshStack();
}


//// the window kit ////

// the frame class every kit window takes, beside .prompt_win (windows.css)
const SERVER_WINDOW_CLASS = 'server_win';

// A read of about LOAD_EXPECTED_MS fills two thirds of the gauge's bar, and one still
// waiting after LOAD_SLOW_MS shows the 'slow' state.
const LOAD_EXPECTED_MS = 1500;
const LOAD_SLOW_MS = 5000;

// The gauge's standard states (loadgauge.js): asking, slow, drawing and offline, each an
// icon, a word and the given line, plus any states of the window's own in lines.extra.
// loadStates('fad fa-car-battery', { asking: 'Submitted request', slow: 'Slow to
//   answer', drawing: 'Processing the answer' })
export function loadStates(windowIcon, lines) {
  const states = {
    asking:  { icon: windowIcon, word: 'Loading', line: lines.asking },
    slow:    { icon: 'fad fa-hourglass-half', word: 'Loading', line: lines.slow },
    drawing: { icon: windowIcon, word: 'Loading', line: lines.drawing },
    offline: { icon: 'fad fa-wifi-slash', word: 'No answer',
      line: lines.offline || 'Press refresh to try again', tone: 'failed' }
  };
  return Object.assign(states, lines.extra || {});
}

//// the server windows' shared parts (windows.css) ////

// the class of a part in a tone: 'warn' -> 'is-warn', 'ok' -> ''
export function toneClass(tone) {
  if (tone === 'ok') {
    return '';
  }
  return `is-${tone}`;
}

// the inside of an indicator in a tone: a ! on yellow and red, nothing on green
export function indicatorMark(tone) {
  if (tone === 'ok') {
    return '';
  }
  return '<i class="fas fa-exclamation"></i>';
}

// the LAN Scanner's round indicator in a tone, with a ! when it is not ok
export function indicatorMarkup(tone, extraClass = '') {
  return `<span class="win-ind win-ind--${tone} ${extraClass}">${indicatorMark(tone)}</span>`;
}

// A small bar filled to a percent, its fill coloured by barClass: '' the theme colour,
// 'is-good' green, 'is-warn' yellow, 'is-fail' red. miniBarMarkup(72, 'is-warn')
export function miniBarMarkup(percent, barClass) {
  let filledPercent = 0;
  if (percent !== null) {
    filledPercent = Math.min(Math.max(percent, 0), 100);
  }
  return `<span class="win-minibar ${barClass}"><span style="width: ${filledPercent}%"></span></span>`;
}

// The Close / Back / Refresh row: <prefix>__close, <prefix>__back and <prefix>__refresh
// (Refresh with the spinner ids the kit holds), Close dismissing through onClose.
function actionsTemplate(prefix, refreshButton, onClose) {
  return `
    <div class="win-actions">
      ${closeButtonTemplate({ buttonId: `${prefix}__close`, onClose: onClose, buttonClass: 'win-action' })}
      ${gridButtonTemplate({ buttonId: `${prefix}__back`, icon: 'fad fa-arrow-left', buttonClass: 'win-action' })}
      ${gridButtonTemplate({
        buttonId: `${prefix}__refresh`,
        icon: 'fad fa-sync-alt',
        buttonClass: 'win-action',
        ...refreshButton,
        iconSpinner: true
      })}
    </div>`;
}

//// the server status window ////

// Opens a server window and starts its first read; while one is open (its App slot is
// set) another press does nothing. The config names the window and says how to read and
// draw it:
//   appSlot      the window.App property holding the open window
//   windowId     the window element's id             prefix  its ids' stem ('ups')
//   icon, title  the title row's                     onBack  its Back's action, if any
//   bodyMarkup   the window's parts, in .win-body    aboveGauge  markup over the gauge
//   loadStates   the gauge's states                  gaugeParts(kitWin)  what the gauge
//   read()       promise of the status               stands in for ([the body])
//   readWhat     the failure report's gerund         draw(kitWin)  draws kitWin.status
//   onButton(kitWin, button)  any buttons of the window's own
//   backHandled(kitWin)  may take a Back press itself; true when it did
//   onOpen(kitWin) / onClose(kitWin)  extra setup and teardown, if any
//   onClosed()   runs after the Close button alone dismissed the window
//   bareBody     true inserts bodyMarkup with no .win-body around it (a window whose
//                body must be the frame's own flex child, as the Disks list is)
//   keepSize     the gauge's: the window keeps its size while the gauge shows
//   gaugeFinish(kitWin)  ends the gauge after a landed read in the window's own way
//   gaugeAfterRead(kitWin)  replaces the kit's whole after-read gauge step
//   pollMs       polls: a read books the next one this long after it lands, a read
//                asked for while one is under way follows it at once, and a failed
//                read is reported only as the window goes offline
// Answers the kit window: { win, body, status, ... }; the window's own fields may be
// added to it in onOpen.
export function serverStatusWindow(config) {
  if (App[config.appSlot]) {
    return App[config.appSlot];
  }
  removeDropdowns();
  const refreshButton = spinnerIds(`${config.prefix}__refresh`);
  const gaugeId = `${config.prefix}__gauge`;
  const close = () => {
    closeServerWindow(config.appSlot);
    if (config.onClosed) {
      config.onClosed();
    }
  };
  let bodyMarkup = `<div class="win-body" id="${config.prefix}__body">${config.bodyMarkup}</div>`;
  if (config.bareBody) {
    bodyMarkup = config.bodyMarkup;
  }
  const win = promptWindow(config.windowId, `
    ${windowTitleTemplate({ icon: config.icon, text: config.title })}
    ${config.aboveGauge || ''}
    ${loadGaugeTemplate(gaugeId)}
    ${bodyMarkup}
    ${actionsTemplate(config.prefix, refreshButton, close)}
  `, `prompt_win ${SERVER_WINDOW_CLASS}`);
  const kitWin = {
    config: config,
    win: win,
    onBack: config.onBack,
    body: document.getElementById(`${config.prefix}__body`),
    // the loading gauge, in the window's place until the first read lands
    gauge: null,
    refreshText: document.getElementById(refreshButton.textId),
    refreshSpinner: document.getElementById(refreshButton.spinnerId),
    // the last status read, or null
    status: null,
    reading: false,
    closed: false,
    // a polled window's (pollMs): the API did not answer the last read, the next read's
    // timer, a read asked for while one ran, and the page gone idle
    offline: false,
    pollTimer: null,
    readAgain: false,
    paused: false
  };
  App[config.appSlot] = kitWin;
  // the window's own setup first, so gaugeParts may use what it stashed
  if (config.onOpen) {
    config.onOpen(kitWin);
  }
  let gaugeParts = [kitWin.body];
  if (config.gaugeParts) {
    gaugeParts = config.gaugeParts(kitWin);
  }
  kitWin.gauge = new LoadGauge({
    win: win,
    gaugeId: gaugeId,
    parts: gaugeParts,
    states: config.loadStates,
    expectedMs: config.expectedMs || LOAD_EXPECTED_MS,
    slowMs: config.slowMs || LOAD_SLOW_MS,
    keepSize: config.keepSize === true
  });
  onButtons(win, button => pressButton(kitWin, button));
  readStatus(kitWin);
  return kitWin;
}

// Closes the window in the App slot, if open; a read under way lands nowhere.
export function closeServerWindow(appSlot) {
  const kitWin = App[appSlot];
  if (!kitWin) {
    return;
  }
  App[appSlot] = null;
  kitWin.closed = true;
  clearTimeout(kitWin.pollTimer);
  kitWin.gauge.destroy();
  if (kitWin.config.onClose) {
    kitWin.config.onClose(kitWin);
  }
  kitWin.win.remove();
}

// The page went idle: stops a polled window's reads until it is resumed. A read under
// way still lands, and books no next one.
export function pausePolledWindow(appSlot) {
  const kitWin = App[appSlot];
  if (!kitWin) {
    return;
  }
  kitWin.paused = true;
  clearTimeout(kitWin.pollTimer);
  kitWin.pollTimer = null;
}

// The page is used again: reads at once if the polled window was paused, then on its
// poll again. While it is not paused, does nothing.
export function resumePolledWindow(appSlot) {
  const kitWin = App[appSlot];
  if (!kitWin || !kitWin.paused) {
    return;
  }
  kitWin.paused = false;
  readStatus(kitWin);
}

// Reads the status and draws it, Refresh's spinner turning meanwhile; a press while it
// reads joins that read (on a polled window, one more read follows it at once). Until a
// read lands the gauge follows it. A failed read is reported and leaves what was drawn;
// a polled window reports only as it goes offline, so a dead API is reported once.
export async function readStatus(kitWin) {
  const config = kitWin.config;
  if (config.pollMs) {
    clearTimeout(kitWin.pollTimer);
  }
  if (kitWin.reading) {
    if (config.pollMs) {
      kitWin.readAgain = true;
    }
    return;
  }
  kitWin.reading = true;
  showSpinner(kitWin.refreshText, kitWin.refreshSpinner, true);
  if (kitWin.status === null) {
    kitWin.gauge.start();
  }
  try {
    kitWin.status = await config.read();
    kitWin.offline = false;
  } catch (error) {
    if (!kitWin.closed && !(config.pollMs && kitWin.offline)) {
      reportError(config.readWhat, error);
    }
    kitWin.offline = true;
  }
  kitWin.reading = false;
  if (kitWin.closed) {
    return;
  }
  showSpinner(kitWin.refreshText, kitWin.refreshSpinner, false);
  drawGaugeAfterRead(kitWin);
  config.draw(kitWin);
  if (!config.pollMs) {
    return;
  }
  if (kitWin.readAgain) {
    kitWin.readAgain = false;
    readStatus(kitWin);
    return;
  }
  if (kitWin.paused) {
    return;
  }
  kitWin.pollTimer = setTimeout(() => readStatus(kitWin), config.pollMs);
}

// After a read, while the gauge shows: no answer (Refresh tries again), or the status
// drawing, which then takes its place, through the window's own gaugeFinish when it
// has one (the Disks window fills in its count and fits its width).
function drawGaugeAfterRead(kitWin) {
  if (kitWin.config.gaugeAfterRead) {
    kitWin.config.gaugeAfterRead(kitWin);
    return;
  }
  if (kitWin.status === null) {
    kitWin.gauge.show('offline');
    return;
  }
  if (kitWin.config.gaugeFinish) {
    kitWin.config.gaugeFinish(kitWin);
    return;
  }
  kitWin.gauge.finish('drawing');
}

// The kit's buttons: Back closes and goes back (unless the window's backHandled took
// the press, as a tile open over the Status window does), Refresh reads again; any
// other press goes to the window's own onButton.
function pressButton(kitWin, button) {
  switch (button.id) {
    case `${kitWin.config.prefix}__back`:
      if (kitWin.config.backHandled && kitWin.config.backHandled(kitWin)) {
        break;
      }
      closeServerWindow(kitWin.config.appSlot);
      if (kitWin.onBack) {
        kitWin.onBack();
      }
      break;
    case `${kitWin.config.prefix}__refresh`:
      readStatus(kitWin);
      break;
    default:
      if (kitWin.config.onButton) {
        kitWin.config.onButton(kitWin, button);
      }
  }
}
