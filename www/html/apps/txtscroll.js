// Automate - the LED text scroller window (server + LED Pi): a message box with colour,
// font and speed menus, sent to the LED pixels as the textscroll effect. main.js draws it
// into the page with textScrollTemplate() and opens it with openTextScroll(). The window
// is part of the Pixels' status scope, so its Send and Clear have the Pixels buttons'
// status icons read again soon after (pixels.js).
// by Ben Provenzano III

import { classDisplay, cleanString, base64URLSafeEncodeText } from '../core/utils.js';
import { registerListeners, gridButtonTemplate, closeButtonTemplate,
  dropdownButtonTemplate, windowTitleTemplate, setWindowTitle } from '../core/buttons.js';
import { statusScopeAttribute } from '../core/status.js';
import { removeDropdowns, openDropdown } from '../core/dropdowns.js';
import { sendLeds, PIXELS_STATUS_SCOPE } from './pixels.js';

// the text scroller's menus: [row id suffix, label, the value a row sets]
const TEXT_SCROLL_COLORS = [['1', 'Green', '00FF00'], ['2', 'Red', 'FF0000'], ['3', 'Blue', '0000FF'],
  ['4', 'Orange', 'FFA500'], ['5', 'Purple', 'A020F0'], ['6', 'Yellow', 'FFCC00'], ['7', 'White', 'FFFFFF']];
const TEXT_SCROLL_FONTS = [['8x8', 'Large', '8x8'], ['5x7', 'Small', '5x7'], ['3x5', 'Narrow', '3x5']];
const TEXT_SCROLL_SPEEDS = [['slowest', 'Slowest', '3.0'], ['slow', 'Slow', '9.0'], ['normal', 'Normal', '12.0'],
  ['fast', 'Fast', '15.0'], ['fastest', 'Fastest', '20.0']];
const TEXT_SCROLL_BUTTON_CLASS = 'button__sml';

// the scroller's settings, kept while the page is open: [colour RRGGBB, font, speed]
const ledScrollData = ['00FF00', '8x8', '12.0'];

// one of the text scroller's three small menu buttons, with its rows
function textScrollMenuTemplate(name, label, rowPrefix, rows) {
  let rowsMarkup = '';
  rows.forEach(([suffix, rowLabel]) => {
    rowsMarkup += `<a id="${rowPrefix}-${suffix}"> ${rowLabel}</a>`;
  });
  return dropdownButtonTemplate({
    buttonId: `btn-menu-textscroll${name}`,
    label: label,
    buttonClass: TEXT_SCROLL_BUTTON_CLASS,
    menuId: `textscroll${name}-menu`,
    menuClass: 'dd-button',
    menuContent: rowsMarkup
  });
}

// the handlers for one text scroller menu, whose rows set field `field` of ledScrollData
function textScrollMenuListeners(name, rowPrefix, rows, field) {
  const listeners = { [`btn-menu-textscroll${name}`]: () => openDropdown(`textscroll${name}-menu`) };
  rows.forEach(([suffix, , value]) => {
    listeners[`${rowPrefix}-${suffix}`] = () => setTextScrollField(field, value);
  });
  return listeners;
}

// The LED text scroller window's markup, hidden until openTextScroll(); nothing for a page
// with no LED pixels: textScrollTemplate({ isLedCapable: true })
export function textScrollTemplate(f) {
  if (!f.isLedCapable) return '';
  return `
<div>
  <div class="textscroll__prompt prompt_win" ${statusScopeAttribute(PIXELS_STATUS_SCOPE)}>
    ${windowTitleTemplate({
      titleId: 'textScrollTitle',
      icon: 'fad fa-text',
      text: 'Textscroll',
      trailing: '<i class="textscroll__dot" id="textScrollDot"></i>'
    })}
    <textarea class="scroll-bar-style" id="textScrollBox" spellcheck="false"></textarea>
    ${textScrollMenuTemplate('color', 'Colors', 'btn-tscolor', TEXT_SCROLL_COLORS)}
    ${textScrollMenuTemplate('font', 'Font', 'btn-tsfont', TEXT_SCROLL_FONTS)}
    ${textScrollMenuTemplate('speed', 'Speed', 'btn-tsspeed', TEXT_SCROLL_SPEEDS)}
    ${closeButtonTemplate({
      buttonId: 'btn-ts-close',
      onClose: () => closeTextScroll(),
      buttonClass: TEXT_SCROLL_BUTTON_CLASS
    })}
    ${gridButtonTemplate({
      buttonId: 'btn-ts-clear',
      icon: 'fad fa-trash-alt',
      buttonClass: TEXT_SCROLL_BUTTON_CLASS,
      statusRefresh: true
    })}
    ${gridButtonTemplate({
      buttonId: 'btn-ts-send',
      icon: 'fad fa-upload',
      buttonClass: TEXT_SCROLL_BUTTON_CLASS,
      statusRefresh: true
    })}
  </div>
</div>`;
}
registerListeners({
  ...textScrollMenuListeners('color', 'btn-tscolor', TEXT_SCROLL_COLORS, 0),
  ...textScrollMenuListeners('font', 'btn-tsfont', TEXT_SCROLL_FONTS, 1),
  ...textScrollMenuListeners('speed', 'btn-tsspeed', TEXT_SCROLL_SPEEDS, 2),
  'btn-ts-clear':             () => clearLEDsMessage(),
  'btn-ts-send':              () => sendTextScroll()
});

// writes the scroller's font and speed into its title, and its colour into the dot after
// them: "TEXTSCROLL · 8X8 · 12.0X ●"
function setTextScrollTitle() {
  const title = document.getElementById('textScrollTitle');
  const [color, font, speed] = ledScrollData;
  setWindowTitle(title, `Textscroll · ${font} · ${speed}x`);
  document.getElementById('textScrollDot').style.backgroundColor = '#' + color;
}

// empties the scroller's box
function clearTextScrollBox() {
  const textbox = document.getElementById('textScrollBox');
  textbox.placeholder = "Enter message";
  textbox.value = '';
}

// opens the scroller
export function openTextScroll() {
  classDisplay("textscroll__prompt", "block");
  clearTextScrollBox();
  setTextScrollTitle();
}

// closes the scroller
function closeTextScroll() {
  classDisplay("textscroll__prompt", "none");
  clearTextScrollBox();
  removeDropdowns();
}

// empties the box and stops the LEDs
function clearLEDsMessage() {
  clearTextScrollBox();
  sendLeds('stop');
}

// a menu row: sets one of colour, font, speed
function setTextScrollField(field, value) {
  ledScrollData[field] = value;
  setTextScrollTitle();
}

// Sends the box's text to the LEDs as base64 of message|color|font|speed, in UTF-8, as the
// LED hosts decode it: any character may be typed, and one the LEDs' fonts lack shows as ?
function sendTextScroll() {
  const textbox = document.getElementById('textScrollBox');
  const message = cleanString(textbox.value.replaceAll("|", "-"));
  if (message === null || message == "") {
    textbox.placeholder = "Message cannot be empty";
    return;
  }
  textbox.placeholder = "Sending message..";
  textbox.value = '';
  const [color, font, speed] = ledScrollData;
  const commands = `${message}|${color}|${font}|${speed}`;
  sendLeds('textscroll', base64URLSafeEncodeText(commands)).then((data) => {
    if (data === null || data == "") {
      textbox.placeholder = "Error sending message!";
    } else {
      textbox.placeholder = "Message sent";
    }
    setTimeout(function() {
      textbox.value = message;
    }, 1000);
  });
}
