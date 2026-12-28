// Automate - the list button's menu and the theme colour; its About row opens the About
// window (about.js). new MainMenu({ isServer }) then .load() applies the saved colour;
// showMenu() opens the menu. The stars row is a 'chkslider' row drawn by drawMenu(), the
// twinkle rate slider.

import { hexToRgb, onDemandModule } from './utils.js';
import { openDropdown, drawMenu } from './dropdowns.js';
import { THEME_COLORS } from './opts.js';

// the colour picker, loaded by its first use
const loadColorPrompt = onDemandModule(() => import('./colorprompt.js'), 'the colour picker');
// the About window, loaded by its first use
const loadAbout = onDemandModule(() => import('../apps/about.js'), 'the About window');

export default class MainMenu {

  static STORAGE_KEY = 'main-color';
  static DEFAULT_COLOR = '#1f2051';

  static MENU_ID = 'mainmenu';

  // Each model's written rows, icon last; the colour and stars rows go in after About.
  // Their handlers are registered in main.js.
  static MENU_HTML = `
    <a id="btn-about">About<i class="fad fa-info"></i></a>
  `;

  static PI_MENU_HTML = `
    <a id="btn-about">About<i class="fad fa-info"></i></a>
    <a id="btn-home-pi">Home<i class="fad fa-home"></i></a>
  `;

  // The stars twinkle slider as a file row: its icons ride on the slider's thumb.
  static STARS_ROW = `stars|chkslider|\n`;

  // on the page while the theme colour is light, so its text can turn black
  static LIGHT_CLASS = 'theme-light';

  // the colour row, and the picker it opens
  static COLOR_ROW_ID = 'menu-theme-color';
  static COLOR_ROW_ICON = 'fad fa-tint';
  static COLOR_ROW_NAME = 'Appearance';
  static COLOR_PROMPT_NAME = 'Set Site ' + MainMenu.COLOR_ROW_NAME;

  // BT.601 weights, for a colour's brightness as the eye reads it
  static LUMA_RED = 299;
  static LUMA_GREEN = 587;
  static LUMA_BLUE = 114;
  static LUMA_TOTAL = 1000;

  // Above this brightness (0-255) the text on the theme colour goes black. Raise it to
  // hold white longer; buttons are --main-trans-35, so they read about a third darker.
  // black 0, blue 29, navy #1f2051 37, red 76, crimson 106, mid grey 128, orange 148, green 150
  static LIGHT_LUMA = 135;

  // isServer picks the menu's rows
  constructor({ isServer }) {
    // the colour painted while the picker is open; saved when it closes
    this.pending = null;
    if (isServer) {
      this.menuTemplate = MainMenu.MENU_HTML;
    } else {
      this.menuTemplate = MainMenu.PI_MENU_HTML;
    }
  }

  //// the theme colour ////

  // the kept colour, or the default
  current() {
    const saved = localStorage.getItem(MainMenu.STORAGE_KEY);
    if (saved === null || saved === '') {
      return MainMenu.DEFAULT_COLOR;
    }
    return saved;
  }

  // Paints the page without saving, as the picker runs this on every move.
  apply(color) {
    const root = document.documentElement;
    root.style.setProperty('--main-color', color);
    root.classList.toggle(MainMenu.LIGHT_CLASS, MainMenu.isLightColor(color));
  }

  // keeps a colour
  save(color) {
    localStorage.setItem(MainMenu.STORAGE_KEY, color);
  }

  // page load: paints and keeps what was kept last time
  load() {
    const color = this.current();
    this.apply(color);
    this.save(color);
  }

  // Is this colour light enough that white text on it is hard to read?
  static isLightColor(color) {
    const rgb = hexToRgb(color);
    const redPart = rgb.red * MainMenu.LUMA_RED;
    const greenPart = rgb.green * MainMenu.LUMA_GREEN;
    const bluePart = rgb.blue * MainMenu.LUMA_BLUE;
    const luma = (redPart + greenPart + bluePart) / MainMenu.LUMA_TOTAL;
    if (!Number.isFinite(luma)) {
      return false; // unreadable value: leave the text as it was
    }
    return luma > MainMenu.LIGHT_LUMA;
  }

  // The list button: toggles the menu, drawn afresh each time it opens.
  showMenu() {
    if (!openDropdown(MainMenu.MENU_ID)) {
      return;
    }
    const menuElement = document.getElementById(MainMenu.MENU_ID);
    this.drawRows(menuElement);
  }

  // Draws the written rows, then drawMenu()'s stars row, and puts it and the colour row
  // after About. removeDynMenus() takes both back out.
  drawRows(menuElement) {
    menuElement.innerHTML = this.menuTemplate;
    drawMenu(MainMenu.STARS_ROW, menuElement.id);
    const starsRow = App.dynMenuNodes[0];
    const colorRow = this.colorRow();
    menuElement.querySelector('#btn-about').after(colorRow, starsRow);
    App.dynMenuNodes.push(colorRow);
    // the picker and the About window, so they are usually in by the time a row is pressed
    loadColorPrompt.preload();
    loadAbout.preload();
  }

  // The colour row: drawn in the theme colour, and opens the picker.
  colorRow() {
    const color = this.current();
    const row = document.createElement('a');
    row.id = MainMenu.COLOR_ROW_ID;
    row.className = 'mainmenu-colorbox';
    row.style.setProperty('background-color', color);
    // dark text once the colour is light
    if (MainMenu.isLightColor(color)) {
      row.classList.add('mainmenu-colorbox--invert');
    }
    row.appendChild(document.createTextNode(MainMenu.COLOR_ROW_NAME));
    // last, so the drop sits on the right with every other row's icon
    const icon = document.createElement('i');
    icon.className = MainMenu.COLOR_ROW_ICON;
    row.appendChild(icon);
    row.addEventListener('click', () => this.openPrompt());
    return row;
  }

  // opens the picker on the kept colour, painting the page live as it moves
  async openPrompt() {
    const colorPromptModule = await loadColorPrompt();
    if (!colorPromptModule) {
      return;
    }
    colorPromptModule.closeColorPrompt();
    const startColor = this.current();
    this.pending = startColor;
    colorPromptModule.showColorPrompt(startColor, (strippedHex) => {
      this.pending = `#${strippedHex}`;
      this.apply(this.pending);
    }, {
      name: MainMenu.COLOR_PROMPT_NAME,
      palette: THEME_COLORS,
      onClose: () => this.closePrompt()
    });
  }

  // the prompt has gone: keeps the colour the page was left on
  closePrompt() {
    if (this.pending === null) {
      return;
    }
    this.save(this.pending);
    this.pending = null;
  }

  //// the about window ////

  // Opens the About window (about.js), unless already open.
  async aboutPrompt() {
    const aboutModule = await loadAbout();
    if (aboutModule) {
      aboutModule.openAboutWindow();
    }
  }
}
