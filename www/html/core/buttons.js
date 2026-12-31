// Automate - buttons and windows: the button templates (grid, dropdown, close), the
// delegated listeners every button is registered with (registerListeners()), window
// titles, text boxes, prompt windows and button spinners.

import { makeElement } from './utils.js';
import { statusIconsTemplate, STATUS_REFRESH_CLASS, DROPDOWN_CLASS } from './status.js';

//// prompt windows and spinners ////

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

// the ids of a device menu button's label and spinner, for dropdownButtonTemplate()
export function spinnerIds(name) {
  return { textId: `${name}-text`, spinnerId: `${name}-spinner` };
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
