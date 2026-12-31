// Automate - dropdown menus: opening and closing, the request token that keeps a late
// reply out of the wrong menu, drawing a menu's rows (drawMenu()), and building each row
// from its row object (createListItem()). A menu's rows are an array of row objects,
// one per row in menu order, written by the module that opens the menu. A row's kind
// names the builder that fills it in (ROW_BUILDERS), and its other properties say what
// the row shows and what a pick of it does.
//
//   { kind: 'item', label: 'USB', indicator: 'grnind',
//     send: { route: 'livingrm/stereo', command: 'usb' } }         a label, sent or called on a pick
//   { kind: 'slider', level: 128,
//     send: { route: 'livingrm/lamp', command: 'wl1_dual_set' } }   a 0-255 slider
//   { kind: 'toggle', on: true,
//     send: { route: 'livingrm/lamp', command: 'wl1_dual' } }       an on / off switch
//
// The properties any row takes are listed above createListItem(), and each kind's own
// above its builder.

import { classDisplay, makeElement } from './utils.js';
import { sendCmd, requestThrottle, newestLevelSender } from './api.js';
import { addThumbIcon, SLIDER_ICONS } from './widgets.js';
import { reportException, logError } from './error.js';
import { reportStatusPick, STATUS_NO_REFRESH_CLASS } from './status.js';
import ToggleSwitch, { toggleSwitchCallback } from './switch.js';
import { SLIDER_MS } from './opts.js';

//// menu request token ////

// Stamped by every menu request and checked on its reply: opening or closing a menu
// invalidates what is in the air, so a slow reply cannot wipe the menu on screen.
let menuDrawToken = 0;

// stamps a new request and answers its token
export function beginMenuRequest() {
  menuDrawToken += 1;
  return menuDrawToken;
}

// is this token still the newest, so that its reply may draw?
export function menuRequestCurrent(token) {
  return token === menuDrawToken;
}

//// dropdowns ////

// What closes the menus other modules own (the bookmarks' and the weather's): the
// page's function, null until setPageMenuCloser() hands it in, and done without.
let closePageMenus = null;

// Sets the function that closes the page's other menus, which removeDropdowns() calls
// as it closes the rest, so this module need not import the page:
// setPageMenuCloser(closePageMenus) in topnav.js
export function setPageMenuCloser(closer) {
  closePageMenus = closer;
}

// Closes every dropdown and takes down what was drawn in them.
export function removeDropdowns() {
  beginMenuRequest();
  classDisplay("dd-content", "none");
  removeDynMenus();
  destroyActiveSwitches();
  if (typeof closePageMenus === 'function') {
    closePageMenus();
  }
}

// Opens a dropdown, or shuts it when open. Answers true when the caller should fill it.
export function openDropdown(menuId) {
  const menuElement = document.getElementById(menuId);
  if (!menuElement) {
    return false;
  }
  if (menuElement.style.display === 'block') {
    menuElement.style.display = 'none';
    return false;
  }
  removeDropdowns();
  menuElement.style.display = 'block';
  fitWindowMenu(menuElement);
  return true;
}

// the space left clear under a menu cut to fit, as under the prompt windows
const WINDOW_MENU_CLEAR_BOTTOM = 5;

// A prompt window stays put as the page scrolls, so a menu hanging from one past the
// screen's bottom edge could never be reached: it is cut to the height left on screen
// and scrolls inside. Answers whether the menu is in a window. Run after it is shown:
// fitWindowMenu(document.getElementById('textscrollcolor-menu'))
function fitWindowMenu(menuElement) {
  menuElement.style.maxHeight = '';
  menuElement.style.overflowY = '';
  if (!menuElement.closest('.prompt_win')) {
    return false;
  }
  const viewportHeight = window.innerHeight || document.documentElement.clientHeight;
  const lowestBottom = viewportHeight - WINDOW_MENU_CLEAR_BOTTOM;
  const menuBounds = menuElement.getBoundingClientRect();
  if (menuBounds.bottom <= lowestBottom) {
    return true;
  }
  const heightLeft = lowestBottom - menuBounds.top;
  menuElement.style.maxHeight = `${heightLeft}px`;
  menuElement.style.overflowY = 'auto';
  return true;
}

// Destroys the menus' toggle switches, which own pointer listeners.
export function destroyActiveSwitches() {
  App.activeSwitches.forEach(toggleSwitch => toggleSwitch.destroy());
  App.activeSwitches = [];
}

//// drawing a menu ////

// Draws a menu's rows, an array of row objects (createListItem()) in menu order, under the
// menu's own rows, then brings the menu into view (scrollMenuIntoView()).
// drawMenu([{ kind: 'item', label: 'USB', indicator: 'grnind' }], 'lr-inputs')
export function drawMenu(rows, menuId) {
  removeDynMenus();
  if (rows === null || rows === undefined) {
    // the request that came back empty has already reported why
    logError(`drawing the ${menuId} menu`, 'no rows came back to draw');
    return;
  }
  if (!Array.isArray(rows) || rows.length === 0) {
    reportException(`drawing the ${menuId} menu`, 'No rows came back to draw.');
    return;
  }
  const menuElement = document.getElementById(menuId);
  if (!menuElement) {
    return;
  }
  const fragment = document.createDocumentFragment();
  for (let rowIndex = 0; rowIndex < rows.length; rowIndex++) {
    const rowElement = createListItem(rows[rowIndex], rowIndex);
    App.dynMenuNodes.push(rowElement);
    fragment.appendChild(rowElement);
  }
  menuElement.appendChild(fragment);
  scrollMenuIntoView(menuElement);
}

// Scrolls down to a menu that runs past the bottom of the viewport; a menu in a
// prompt window, which the page scrolls under, is cut to fit instead.
function scrollMenuIntoView(menuElement) {
  if (fitWindowMenu(menuElement)) {
    return;
  }
  const viewportHeight = window.innerHeight || document.documentElement.clientHeight;
  const menuBounds = menuElement.getBoundingClientRect();
  if (menuBounds.bottom <= viewportHeight) {
    return;
  }
  const pageScrollTop = window.pageYOffset || document.documentElement.scrollTop;
  const menuPageTop = menuBounds.top + pageScrollTop;
  // only move down, and never past the top of the menu
  if (menuPageTop > pageScrollTop) {
    window.scrollTo({ top: menuPageTop, behavior: 'smooth' });
  }
}

// Takes every drawn row out of the page, with its switches and pending slider send.
export function removeDynMenus() {
  if (App.dynMenuNodes.length === 0) {
    return;
  }
  forgetDrawnSliders();
  destroyActiveSwitches();
  App.dynMenuNodes.forEach(rowElement => rowElement.remove());
  App.dynMenuNodes.length = 0;
}

//// rows: indicators ////

// The indicator type of a row whose item is running: a green play in the dot's place
// and at its size. An LED menu's running effect has it (ledEffectIndicator()).
export const PLAYING_INDICATOR = 'playind';

// The dot class each indicator type draws. indicator() in utils.js answers the green
// and the black one for an on / off row.
const INDICATOR_CLASSES = {
  'blkind': '',
  'grnind': 'ind_dot_green',
  'ylwind': 'ind_dot_yellow',
  'redind': 'ind_dot_red',
  [PLAYING_INDICATOR]: 'ind_dot_play'
};

// the glyph an indicator type holds, which its class draws in the dot's place (dropdowns.css)
const INDICATOR_GLYPHS = {
  [PLAYING_INDICATOR]: 'fas fa-play'
};

// Draws an indicator at the end of a row: a dot in the type's colour, or the type's
// glyph in the dot's place (PLAYING_INDICATOR). A type that is no indicator type draws
// nothing.
// appendIndicator(rowElement, 'grnind', 'Maze')
function appendIndicator(rowElement, indicatorType, rowLabel) {
  if (!Object.prototype.hasOwnProperty.call(INDICATOR_CLASSES, indicatorType)) {
    return;
  }
  const indicatorDot = makeElement('span', 'ind_dot');
  const dotColorClass = INDICATOR_CLASSES[indicatorType];
  if (dotColorClass !== '') {
    indicatorDot.classList.add(dotColorClass);
  }
  if (Object.prototype.hasOwnProperty.call(INDICATOR_GLYPHS, indicatorType)) {
    indicatorDot.appendChild(makeElement('i', INDICATOR_GLYPHS[indicatorType]));
  }
  indicatorDot.id = "ind-" + rowLabel;
  rowElement.appendChild(indicatorDot);
}

//// rows: building one ////

// row kind -> the function that fills the row in
const ROW_BUILDERS = {
  'item': buildItemRow,
  'slider': buildSliderRow,
  'toggle': buildToggleRow
};

// on a row a press of which must not close the menu it sits in (handleClicks() in main.js)
const KEEP_MENU_OPEN_CLASS = 'nohide';

// Builds one row of a menu from its row object, and answers its element. rowIndex is the
// row's place in its menu, which names its element (menu-0). Any row takes:
//   kind             'item', 'slider' or 'toggle' (ROW_BUILDERS)
//   label            the row's text
//   icon             an icon's classes, drawn before the label ('fad fa-turntable')
//   endIcon          an icon's classes, drawn after the label ('fad fa-cog')
//   id               the element's id in place of menu-<rowIndex>, for a row its module
//                    registered a listener for (registerListeners())
//   rowClass         a class for the row's element
//   keepMenuOpen     true for a row whose press leaves its menu open
//   noStatusRefresh  true for a row that turns nothing on or off, in the menu of a
//                    button whose picks have a status read again (STATUS_NO_REFRESH_CLASS)
// createListItem({ kind: 'item', label: 'Phono', icon: 'fad fa-turntable' }, 2)
function createListItem(row, rowIndex) {
  const rowElement = document.createElement('a');
  rowElement.id = "menu-" + rowIndex;
  if (row.id) {
    rowElement.id = row.id;
  }
  let rowLabel = '';
  if (row.label !== undefined && row.label !== null) {
    rowLabel = String(row.label);
  }
  if (row.icon) {
    rowElement.appendChild(iconLabel(row.icon, rowLabel));
  } else {
    rowElement.innerText = rowLabel;
  }
  if (row.endIcon) {
    rowElement.appendChild(makeElement('i', row.endIcon));
  }
  if (row.rowClass) {
    rowElement.classList.add(row.rowClass);
  }
  if (Object.prototype.hasOwnProperty.call(ROW_BUILDERS, row.kind)) {
    const buildRow = ROW_BUILDERS[row.kind];
    buildRow(row, rowElement);
  } else {
    // the row is left as its label
    logError('drawing a menu row', `'${row.kind}' is no kind of row`);
  }
  if (row.keepMenuOpen === true) {
    rowElement.classList.add(KEEP_MENU_OPEN_CLASS);
  }
  if (row.noStatusRefresh === true) {
    rowElement.classList.add(STATUS_NO_REFRESH_CLASS);
  }
  return rowElement;
}

// A row's label with its icon before it, the icon in a fixed-width column so the labels
// of a menu line up: <span class="menu-icon-label"><i class="fad fa-turntable"></i>Phono</span>
function iconLabel(iconClasses, labelText) {
  const labelElement = makeElement('span', 'menu-icon-label');
  labelElement.appendChild(makeElement('i', iconClasses));
  labelElement.appendChild(document.createTextNode(labelText));
  return labelElement;
}

//// rows: item ////

// An item row: a label, and what a pick of it does. It takes:
//   indicator  an indicator type, drawn after the label (indicator() in utils.js,
//              'ylwind', 'redind', PLAYING_INDICATOR); none when left out
//   send       { route, command, value }: the command a pick sends to the device's
//              route, with its value when it has one
//   onPick     () => void: called on a pick, for a row that does something else
// A row with neither send nor onPick only shows its label (Error, Offline, Muted).
// { kind: 'item', label: 'Stay On', indicator: 'grnind',
//   send: { route: 'bathrm/light', command: 'bthr-light1_main_mode_set', value: '2' } }
// { kind: 'item', label: 'More...', endIcon: 'fad fa-cog', onPick: () => openPixelsWindow() }
function buildItemRow(row, rowElement) {
  if (row.indicator) {
    appendIndicator(rowElement, row.indicator, row.label);
  }
  if (row.send) {
    rowElement.addEventListener("click", function() {
      sendCmd(row.send.route, row.send.command, row.send.value);
    });
  }
  if (typeof row.onPick === 'function') {
    rowElement.addEventListener("click", function() {
      row.onPick();
    });
  }
}

//// rows: slider ////

const SLIDER_MIN = 0;
const SLIDER_MAX = 255;
const SLIDER_STEP = 1;

// every slider row's levels, in the order they were set; a dragged slider sends at
// most every SLIDER_MS (opts.js), and one throttle serves every slider
const sendNewestLevel = newestLevelSender(sendCmd);
const throttledSliderSend = requestThrottle((route, command, level) => {
  sendNewestLevel(route, command, level);
}, SLIDER_MS);
// a dragged slider that hands its level on (onLevel) does so at the same pace
const throttledLevelHandler = requestThrottle((onLevel, level) => {
  onLevel(level);
}, SLIDER_MS);

// on a slider row that goes with its menu's switch (whileOn)
const SLIDER_WHILE_ON_CLASS = 'slider-while-on';

// The slider rows on the page, [{ element, send, whileOn }], so that a switch turned
// off can find the sliders of its menu (removeSlidersWhileOn()). Emptied as the drawn
// rows are taken down (forgetDrawnSliders()).
let drawnSliders = [];

// A slider row, 0-255, its thumb carrying an icon. It takes:
//   level    where the thumb starts
//   send     { route, command }: each level is sent as the command's value to the
//            device's route, while dragged, throttled, and once more on release so the
//            last one lands. The release counts as a pick of the menu's item
//            (reportStatusPick()).
//   onLevel  (level) => void: handed each level as a number at the same pace, for a
//            browser-side setting, which sends nothing
//   icons    the thumb's icons (SLIDER_ICONS in widgets.js); the bulbs when left out
//   whileOn  true for a slider that is there only while its menu's switch is on, and is
//            taken out when the switch is turned off
// { kind: 'slider', level: 128, send: { route: 'livingrm/lamp', command: 'wl1_dual_set' } }
function buildSliderRow(row, rowElement) {
  const slider = document.createElement('input');
  slider.classList.add("slider-wide");
  slider.type = 'range';
  slider.min = SLIDER_MIN;
  slider.max = SLIDER_MAX;
  slider.value = row.level;
  slider.step = SLIDER_STEP;
  let sliderSend = null;
  if (row.send) {
    sliderSend = row.send;
    sendSliderLevel(slider, sliderSend, rowElement);
  }
  if (typeof row.onLevel === 'function') {
    handSliderLevel(slider, row.onLevel);
  }
  const isWhileOn = row.whileOn === true;
  if (isWhileOn) {
    rowElement.classList.add(SLIDER_WHILE_ON_CLASS);
  }
  rowElement.appendChild(slider);
  rowElement.classList.add('slider-wide_container');
  rowElement.classList.add('no-hover');
  let thumbIcons = SLIDER_ICONS.brightness;
  if (row.icons) {
    thumbIcons = row.icons;
  }
  addThumbIcon(rowElement, slider, thumbIcons);
  drawnSliders.push({
    element: rowElement,
    send: sliderSend,
    whileOn: isWhileOn
  });
}

// A slider row's sends: its level as the value of its command on its route while
// dragged, throttled, and once more on release so the last one lands, always after the
// ones before it. The release counts as a pick of the menu's item (reportStatusPick()).
function sendSliderLevel(slider, sliderSend, rowElement) {
  slider.addEventListener('input', (event) => {
    throttledSliderSend(sliderSend.route, sliderSend.command, event.target.value);
  });
  slider.addEventListener('change', (event) => {
    throttledSliderSend.cancel();
    sendNewestLevel(sliderSend.route, sliderSend.command, event.target.value);
    reportStatusPick(rowElement);
  });
}

// Hands a slider's level to onLevel as a number while dragged, throttled, and once more
// on release so the last one lands.
function handSliderLevel(slider, onLevel) {
  slider.addEventListener('input', (event) => {
    throttledLevelHandler(onLevel, Number(event.target.value));
  });
  slider.addEventListener('change', (event) => {
    throttledLevelHandler.cancel();
    onLevel(Number(event.target.value));
  });
}

// A switch was turned off: drops the level each slider of its menu still has waiting to
// be sent, and takes the whileOn sliders out of the menu.
function removeSlidersWhileOn(switchRowElement) {
  const menuElement = switchRowElement.parentElement;
  drawnSliders.forEach(drawnSlider => {
    if (drawnSlider.element.parentElement !== menuElement) {
      return;
    }
    if (drawnSlider.send !== null) {
      sendNewestLevel.drop(drawnSlider.send.route, drawnSlider.send.command);
    }
    if (drawnSlider.whileOn) {
      throttledSliderSend.cancel();
      drawnSlider.element.remove();
    }
  });
}

// Forgets the slider rows, with a level still waiting for its throttle, as the drawn
// rows are taken down (removeDynMenus()).
function forgetDrawnSliders() {
  throttledSliderSend.cancel();
  drawnSliders = [];
}

//// rows: toggle ////

// A toggle row: an on / off switch. It takes:
//   on    true while the switch starts on
//   send  { route, command }: a flip sends <command>on or <command>off to the device's
//         route, and turning it off takes the menu's whileOn sliders out. A flip counts
//         as a pick of the menu's item (reportStatusPick()): the switch keeps its click
//         from the page.
// { kind: 'toggle', on: true, send: { route: 'bedrm/hub', command: 'brlamp1' } }
function buildToggleRow(row, rowElement) {
  rowElement.classList.add('no-hover');
  const offCommand = `${row.send.command}off`;
  const toggleSwitch = new ToggleSwitch(rowElement, {
    id: `${row.send.route}-${row.send.command}`,
    checked: row.on === true,
    cmdHost: row.send.route,
    command: row.send.command,
    onToggle: (payload) => {
      if (payload.cmd === offCommand) {
        removeSlidersWhileOn(rowElement);
      }
      toggleSwitchCallback(payload);
      reportStatusPick(rowElement);
    }
  });
  toggleSwitch.activate();
  App.activeSwitches.push(toggleSwitch);
}
