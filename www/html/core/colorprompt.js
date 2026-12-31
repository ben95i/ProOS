// Automate - colour picker prompt: saturation / value map, hue slider and palette
// swatches, drawn into the page's color-popup element. A colour picked is named in the
// title for a few seconds. Colours reach onColorChange as hex without the "#", throttled
// while dragging.

import { hexToRgb, rgbToHex, rgbToHexFromStyle, hsvToRgb, rgbToHsv } from './utils.js';
import { sendCmd, requestThrottle, newestLevelSender } from './api.js';
import { closeButtonTemplate, windowTitleTemplate, setWindowTitle } from './buttons.js';
import { DEVICE_COLORS, COLOR_PICKED_MESSAGE_MS } from './opts.js';

const PROMPT_ANCHOR_ID = 'color-popup';
const TITLE_ID = 'color-popup-title';
const HEX_COLOR = /^#[0-9A-F]{6}$/i;

// Sends a device its colours in the order they were picked, one on its way at a time, so
// a colour held up on the way never lands after the one picked last (api.js).
const sendColorInOrder = newestLevelSender(sendCmd);

// Destroys an open prompt, as one left mid-drag holds listeners on window.
export function closeColorPrompt() {
  if (App.colorPrompt) {
    App.colorPrompt.destroy();
    App.colorPrompt = null;
  }
}

// Opens the page's one prompt on startHex, without sending that colour.
// options: name (in the title, 'Bed Lights' -> BED LIGHTS COLOR), palette (its swatches,
// [hex, name] each, DEVICE_COLORS in opts.js when left out), onClose
export function showColorPrompt(startHex, onColorChange, options) {
  closeColorPrompt();
  const colorPrompt = new ColorPrompt(onColorChange, options);
  colorPrompt.show();
  colorPrompt.updateStateFromHex(startHex, false);
  App.colorPrompt = colorPrompt;
}

// Opens the prompt for a device and sends each colour picked, RRGGBB as the value of
// the command on the device's route (/api/<route>/<command>?value=<RRGGBB>).
// onColorSent, when given, is called as each colour is sent.
// openColorPrompt('leds', 'color', 'Pixels', () => refreshPixelsStatus())
export function openColorPrompt(route, command, title, onColorSent) {
  showColorPrompt('#000000', (strippedHex) => {
    sendColorInOrder(route, command, strippedHex);
    if (typeof onColorSent === 'function') {
      onColorSent();
    }
  }, {
    name: title
  });
}

class ColorPrompt {

  static THROTTLE_DELAY_MS = 50;
  // the title's message for a colour picked, which stands in the title's place for
  // COLOR_PICKED_MESSAGE_MS (opts.js)
  static PICKED_NAME_TEXT = 'color set to ';
  static PICKED_HEX_TEXT = 'color set to hex: ';
  // the hex digits in that message
  static HEX_CLASS = 'color-popup-hex';

  // options: see showColorPrompt()
  constructor(onColorChangeCallback, options) {
    this.anchorElement = document.getElementById(PROMPT_ANCHOR_ID);
    this.onColorChangeCallback = onColorChangeCallback;
    this.presetColors = [];
    // uppercase hex -> its palette name, for the title's message
    this.presetNames = new Map();
    this.palette = DEVICE_COLORS;
    if (options.palette) {
      this.palette = options.palette;
    }
    this.promptTitle = options.name;
    this.onCloseCallback = options.onClose;
    this.currentHue = 0;
    this.currentSaturation = 1;
    this.currentValue = 1;
    this.isDraggingMap = false;
    // the swatches drawn, each with its colour as it is compared with the one picked
    // (buildPresetGrid()): [{ element, hex }]
    this.swatches = [];
    // the wait that puts the title back after a picked colour's message, null with none
    this.titleRestoreTimer = null;
    // sends a colour at most once per THROTTLE_DELAY_MS, the newest always following
    // (api.js requestThrottle); a release flushes the one it is holding back
    this.sendColor = requestThrottle(
      hexString => this.onColorChangeCallback(hexString),
      ColorPrompt.THROTTLE_DELAY_MS
    );
    // kept so destroy() can take them off window
    this.boundUpdateMapPointer = this.updateMapPointer.bind(this);
    this.boundStopMapDrag = this.stopMapDrag.bind(this);
  }

  // builds the markup and puts it in the anchor element
  show() {
    this.anchorElement.innerHTML = `
      <div class="color-popup-content">
        ${windowTitleTemplate({ icon: 'fad fa-palette', text: this.promptTitle, titleId: TITLE_ID })}

        <div id="color-map">
          <div id="color-map-bg" class="color-map-layer"></div>
          <div class="color-map-layer map-layer-white"></div>
          <div class="color-map-layer map-layer-black"></div>
          <div id="color-pointer"></div>
        </div>

        <div class="hue-slider-container">
          <input type="range" class="slider-wide" id="slider-hue" min="0" max="360" value="0">
        </div>

        <div class="color-grid scroll-bar-style" id="preset-color-grid"></div>

        <div class="color-popup-actions">
          ${closeButtonTemplate({
            buttonId: 'btn-color-close',
            onClose: () => closeColorPrompt(),
            buttonClass: 'button_left_txtwin color-popup-btn'
          })}
        </div>
      </div>
    `;
    this.colorMapElement           = this.anchorElement.querySelector('#color-map');
    this.colorMapBackgroundElement = this.anchorElement.querySelector('#color-map-bg');
    this.colorPointerElement       = this.anchorElement.querySelector('#color-pointer');
    this.hueSliderElement          = this.anchorElement.querySelector('#slider-hue');
    this.presetGridElement         = this.anchorElement.querySelector('#preset-color-grid');
    this.titleElement              = this.anchorElement.querySelector(`#${TITLE_ID}`);
    this.setPresets(this.palette);
    this.buildPresetGrid();
    this.bindEvents();
    this.anchorElement.style.display = 'flex';
  }

  // Clears the markup and its listeners; onClose is told once, after the markup has gone.
  destroy() {
    this.sendColor.cancel();
    this.cancelTitleRestore();
    this.releaseDragListeners();
    this.anchorElement.innerHTML = '';
    this.anchorElement.style.display = 'none';
    if (this.onCloseCallback) {
      const closeCallback = this.onCloseCallback;
      this.onCloseCallback = null;
      closeCallback();
    }
  }

  // Keeps a palette ([hex, name] each) with its name lookup, dropping any colour that is
  // not six digit hex: setPresets([['#FF9329', 'Candle']])
  setPresets(palette) {
    this.presetColors = [];
    this.presetNames.clear();
    palette.forEach(([hexValue, colorName]) => {
      const hexColor = hexValue.trim();
      if (!HEX_COLOR.test(hexColor)) {
        return;
      }
      const upperColor = hexColor.toUpperCase();
      this.presetColors.push({ color: upperColor, name: colorName });
      if (colorName) {
        this.presetNames.set(upperColor, colorName);
      }
    });
  }

  // draws the swatches; an empty grid stands down
  buildPresetGrid() {
    this.presetGridElement.innerHTML = '';
    this.swatches = [];
    this.presetColors.forEach(preset => {
      const colorHexCode = preset.color;
      const swatchElement = document.createElement('div');
      swatchElement.className = 'color-swatch';
      swatchElement.style.backgroundColor = colorHexCode;
      // read back once here, as the browser holds it, rather than on every move of a drag
      const swatchHex = rgbToHexFromStyle(swatchElement.style.backgroundColor);
      this.swatches.push({ element: swatchElement, hex: swatchHex });
      swatchElement.addEventListener('click', () => {
        this.updateStateFromHex(colorHexCode, true);
      });
      this.presetGridElement.appendChild(swatchElement);
    });
    let gridDisplay = 'none';
    if (this.presetColors.length > 0) {
      gridDisplay = 'grid';
    }
    this.presetGridElement.style.display = gridDisplay;
  }

  // binds the prompt's own controls; they go with the markup
  bindEvents() {
    this.hueSliderElement.addEventListener('input', (event) => this.handleHueInput(event));
    this.hueSliderElement.addEventListener('change', () => this.handleHueRelease());
    this.colorMapElement.addEventListener('pointerdown', (event) => this.startMapDrag(event));
  }

  // stops following the pointer
  releaseDragListeners() {
    window.removeEventListener('pointermove', this.boundUpdateMapPointer);
    window.removeEventListener('pointerup', this.boundStopMapDrag);
    window.removeEventListener('pointercancel', this.boundStopMapDrag);
  }

  // paints the map background for the hue held
  paintMapBackground() {
    this.colorMapBackgroundElement.style.background =
      `hsl(${this.currentHue}, 100%, 50%)`;
  }

  // the hue slider moved
  handleHueInput(event) {
    this.currentHue = parseFloat(event.target.value);
    this.paintMapBackground();
    this.updateUIFromState(true);
  }

  // the slider was released on the hue its last move set
  handleHueRelease() {
    this.finishPick();
  }

  // a press on the map: follows the pointer until release
  startMapDrag(event) {
    this.isDraggingMap = true;
    this.updateMapPointer(event);
    window.addEventListener('pointermove', this.boundUpdateMapPointer);
    window.addEventListener('pointerup', this.boundStopMapDrag);
    window.addEventListener('pointercancel', this.boundStopMapDrag);
  }

  // saturation runs left to right across the map, value bottom to top
  updateMapPointer(event) {
    if (!this.isDraggingMap) {
      return;
    }
    const mapBoundingRect = this.colorMapElement.getBoundingClientRect();
    const rawPointerX = event.clientX - mapBoundingRect.left;
    const rawPointerY = event.clientY - mapBoundingRect.top;
    const mapWidth = mapBoundingRect.width;
    const mapHeight = mapBoundingRect.height;
    const clampedPointerX = Math.max(0, Math.min(rawPointerX, mapWidth));
    const clampedPointerY = Math.max(0, Math.min(rawPointerY, mapHeight));
    const saturationFraction = clampedPointerX / mapWidth;
    const depthFraction = clampedPointerY / mapHeight;
    const valueFraction = 1 - depthFraction;
    this.colorPointerElement.style.left = `${saturationFraction * 100}%`;
    this.colorPointerElement.style.top = `${depthFraction * 100}%`;
    this.currentSaturation = saturationFraction;
    this.currentValue = valueFraction;
    this.updateUIFromState(true);
  }

  // the map was released on the colour its last move set
  stopMapDrag() {
    this.isDraggingMap = false;
    this.finishPick();
    this.releaseDragListeners();
  }

  // A drag ended. Its colour is the last move's, which the sender already has, so it is
  // not handed over again (that sent every released colour twice): the title's message
  // starts over, and the sender lets go of the colour now, even inside the throttle.
  finishPick() {
    this.showPickedColor(this.currentHex());
    this.sendColor.flush();
  }

  // the colour the state holds, as hex: '#FF9329'
  currentHex() {
    const rgbObject = hsvToRgb(this.currentHue, this.currentSaturation, this.currentValue);
    return rgbToHex(rgbObject.red, rgbObject.green, rgbObject.blue);
  }

  // sets the state, the slider and the map pointer from a hex colour
  updateStateFromHex(hexString, triggerCallback) {
    const rgbObject = hexToRgb(hexString);
    const hsvObject = rgbToHsv(rgbObject.red, rgbObject.green, rgbObject.blue);
    this.currentHue = hsvObject.hue;
    this.currentSaturation = hsvObject.saturation;
    this.currentValue = hsvObject.value;
    this.hueSliderElement.value = this.currentHue;
    this.paintMapBackground();
    const saturationPercentage = this.currentSaturation * 100;
    const depthPercentage = (1 - this.currentValue) * 100;
    this.colorPointerElement.style.left = `${saturationPercentage}%`;
    this.colorPointerElement.style.top = `${depthPercentage}%`;
    this.updateUIFromState(triggerCallback);
  }

  // Repaints the swatch highlight; a colour picked (triggerCallback) is also named in
  // the title and sent on.
  updateUIFromState(triggerCallback) {
    const hexString = this.currentHex();
    this.swatches.forEach(swatch => {
      swatch.element.classList.toggle('active-swatch', swatch.hex === hexString);
    });
    if (triggerCallback) {
      this.showPickedColor(hexString);
      this.dispatchColorCommand(hexString);
    }
  }

  // A colour's palette name, or '' when it has none: '#0000FF' -> 'Blue'
  presetNameOf(hexString) {
    const presetName = this.presetNames.get(hexString.toUpperCase());
    const hasName = typeof presetName === 'string' && presetName !== '';
    if (hasName) {
      return presetName;
    }
    return '';
  }

  // Writes the title's message for a colour: its palette name when it has one, or its
  // hex, the digits in a span of their own in the hex font (HEX_CLASS).
  // '#0000FF' -> 'color set to Blue', '#12AB34' -> 'color set to hex: 12AB34'
  writePickedColor(hexString) {
    const presetName = this.presetNameOf(hexString);
    if (presetName !== '') {
      setWindowTitle(this.titleElement, ColorPrompt.PICKED_NAME_TEXT + presetName);
      return;
    }
    setWindowTitle(this.titleElement, ColorPrompt.PICKED_HEX_TEXT);
    const hexElement = document.createElement('span');
    hexElement.className = ColorPrompt.HEX_CLASS;
    hexElement.textContent = hexString.toUpperCase().replace('#', '');
    this.titleElement.querySelector('span').appendChild(hexElement);
  }

  // Names a picked colour in the title for COLOR_PICKED_MESSAGE_MS, then puts the title back;
  // a colour picked meanwhile replaces the message and starts the wait over.
  showPickedColor(hexString) {
    this.cancelTitleRestore();
    this.writePickedColor(hexString);
    this.titleRestoreTimer = setTimeout(() => {
      this.titleRestoreTimer = null;
      setWindowTitle(this.titleElement, this.promptTitle);
    }, COLOR_PICKED_MESSAGE_MS);
  }

  // drops the wait that would put the title back
  cancelTitleRestore() {
    if (this.titleRestoreTimer === null) {
      return;
    }
    clearTimeout(this.titleRestoreTimer);
    this.titleRestoreTimer = null;
  }

  // hands a colour to the throttled sender, without its "#"
  dispatchColorCommand(hexString) {
    this.sendColor(hexString.replace('#', ''));
  }
}
