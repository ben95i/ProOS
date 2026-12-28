// Automate - page entry. Draws the page for this device model, runs every button
// through one delegated click listener, and owns the page-level windows and teardown.
// by Ben Provenzano III

import { classDisplay, cleanString, base64URLSafeEncode, sendCmd, isNumeric,
  TIMEOUT_INTERVAL, setDisplayById, menuRow, registerListeners,
  dispatchRegisteredListener, gridButtonTemplate, closeButtonTemplate, dropdownButtonTemplate,
  GoToExtPage, onDemandModule, singleFlight, windowTitleTemplate, setWindowTitle } from './utils.js';
import { clearVolumePopupTimer } from './volctrl.js';
import { clearPopupTimer, installErrorHandlers } from './error.js';
import { installViewportScale } from './viewport.js';
import { installWindowStack } from './winstack.js';
import { LED_PI, SITE_NAME, PAGE_NAME, HOME_PAGE_URL, EXT_PAGES } from './opts.js';
import { configureMenus, removeDropdowns, openDropdown, drawMenu,
  destroyActiveSwitches, beginMenuRequest, menuRequestCurrent,
  showLedEffectMenu, showPowerMenu, sendLeds, SLIDER_ICONS, reportStatusPick } from './dropdowns.js';
import { LIVING_ROOM_CONFIG } from './livingrm.js';
import { BEDROOM_CONFIG } from './bedrm.js';
import { BATHROOM_CONFIG, closeBathroomSettings } from './bathrm.js';
import { serverOptionsTemplate, openServerOptions, closeServerWindows,
  loadLanScanner, loadBackupWizard, loadVmsWindow, loadDisksWindow, loadUpsWindow,
  loadPveStatusWindow } from './server.js';
import RoomStateManager from './roomstate.js';
import RoomSwipe, { roomCubeTemplate } from './roomswipe.js';
import AnimatedBackground from './stars.js';
import MainMenu from './mainmenu.js';
import WeatherWidget from './weather.js';
import { WiFiNavIcon } from './wifistatus.js';

// The feature windows, loaded by their first use. A server page loads them once it is idle
// (preloadFeatureWindows()), so a press does not wait on the network; a Pi loads only what
// it opens.
const loadThermo = onDemandModule(() => import('./thermo.js'), 'the temperature window');
const loadPixels = onDemandModule(() => import('./pixels.js'), 'the Pixels window');
const loadColorPrompt = onDemandModule(() => import('./colorprompt.js'), 'the colour picker');
const loadLists = onDemandModule(() => import('./lists.js'), 'the lists window');
const loadBookmarks = onDemandModule(() => import('./bookmarks.js'), 'the bookmarks menu');
const loadCamera = onDemandModule(() => import('./camera.js'), 'the camera window');
// a Pi's Wi-Fi selector, opened by its top bar icon; never on the server page
const loadWiFiSelector = onDemandModule(() => import('./wifisel.js'), 'the Wi-Fi selector');
const SERVER_PRELOADS = [loadThermo, loadPixels, loadColorPrompt, loadLists, loadBookmarks, loadCamera,
  loadLanScanner, loadBackupWizard, loadVmsWindow, loadDisksWindow, loadUpsWindow,
  loadPveStatusWindow];
// the longest a server page waits for an idle moment before preloading them
const PRELOAD_WAIT_MS = 2000;

// openings in progress, so a second press while the module loads is not a second open
const openingWindows = { lists: null, bookmarks: null };
// bumped by closePopup(), so a camera still loading does not open over what came after
let cameraOpenCount = 0;

// The rooms, in room menu order; a browser with nothing saved opens on the first.
const ROOM_CONFIGS = {
  [LIVING_ROOM_CONFIG.key]: LIVING_ROOM_CONFIG,
  [BEDROOM_CONFIG.key]: BEDROOM_CONFIG,
  [BATHROOM_CONFIG.key]: BATHROOM_CONFIG
};

// The API route of the room on screen, as its module is named: currentRoomRoute() -> 'livingrm'
function currentRoomRoute() {
  return ROOM_CONFIGS[App.currentRoom].apiName;
}

// The scenes' route: every room's (/api/scenes/all-on, all-off), and below a room's
// route its own (/api/<room>/scenes/on, off, lights-on, lights-off)
const SCENES_ROUTE = 'scenes';

// Starts a scene of the room on screen: sendRoomScene('lights-off')
function sendRoomScene(scene) {
  sendCmd(`${currentRoomRoute()}/${SCENES_ROUTE}`, scene);
}

let serverMode = false;
window.App = {
  starBackground: null,
  roomStateManager: null,
  roomSwipe: null,
  weatherWidget: null,
  uploader: null,
  lists: null,
  bookmarks: null,
  cameraView: null,
  colorPrompt: null,
  bathroomSettings: null,
  thermoWindow: null,
  pixelsWindow: null,
  lanScanner: null,
  backupWizard: null,
  vmsWindow: null,
  disksWindow: null,
  upsWindow: null,
  pveStatusWindow: null,
  mainMenu: null,
  activeSwitches: [],
  dynMenuNodes: [],
  sysModel: null,
  activityTimeout: null,
  ledScrollData: [
    '00FF00', '8x8', '12.0'
  ]
};

// while the page is first drawn, main.css turns every transition off (see holdTransitions)
const PAGE_LOADING_CLASS = 'page-loading';

// entry point
window.addEventListener("DOMContentLoaded", () => {
  holdTransitions();
  installErrorHandlers();
  installViewportScale();
  loadPage();
  // the theme before anything reads the page's styles (the window stack does): styles read
  // without it would fade to it, the buttons and outlines coming in from no colour
  loadMainMenu();
  installWindowStack();
  loadFeatures();
});

// Draws the first frames with no transitions, so the page shows at once as it is rather
// than fading in from a style it had for a moment while it was being drawn. Lets them run
// again once the first frame is on screen: the second frame callback comes after it.
function holdTransitions() {
  const root = document.documentElement;
  root.classList.add(PAGE_LOADING_CLASS);
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      root.classList.remove(PAGE_LOADING_CLASS);
    });
  });
}

// the main menu, and the theme colour kept last time painted onto the page
function loadMainMenu() {
  App.mainMenu = new MainMenu({ isServer: serverMode });
  App.mainMenu.load();
}

// names the page from opts.js and draws its model's markup
function loadPage() {
  App.sysModel = PAGE_NAME;
  document.title = PAGE_NAME;
  document.body.insertAdjacentHTML('afterbegin', buildPageHTML(App.sysModel));
}

// starts what the page runs: the server's services, stars and timers
function loadFeatures() {
  if (serverMode) {
    serverFeatures();
  } else {
    piFeatures();
  }
  App.starBackground = new AnimatedBackground('star-field', starsTwinkleLevel());
  App.starBackground.activate();
  document.addEventListener('click', handleClicks);
  resetActivityTimer();
}

// starts the server page's own services: the last room, the room selector's swipe, its
// status, the weather
function serverFeatures() {
  selectRoom(localStorage.getItem("ctls-mode"));
  App.roomSwipe = new RoomSwipe('room_anchor', {
    neighbourName: (step) => ROOM_CONFIGS[neighbourRoomKey(step)].name,
    onTurn: turnRoom,
    onRest: restOnRoom
  });
  App.roomSwipe.activate();
  App.roomStateManager = new RoomStateManager(onRoomStatusHvac, currentRoomRoute);
  App.weatherWidget = new WeatherWidget();
  App.weatherWidget.activate();
  // the Pixels window reaches every LED host through the server's API, and a pick that
  // changes a device reads the room again soon
  configureMenus({ openPixels: openPixelsWindow, onStatusPick: onStatusPick });
  preloadFeatureWindows();
}

// starts a Pi page's own service: the network icon in the top bar, which reads the Pi's
// status once now
function piFeatures() {
  App.wifiNavIcon = new WiFiNavIcon('wifi_anchor', 'wifi-menu', { openSelector: openWiFiSelector });
  App.wifiNavIcon.activate();
}

// The top bar's Wi-Fi icon: opens the Wi-Fi selector, which hands each status it reads
// to onStatus, the icon's redraw.
async function openWiFiSelector(onStatus) {
  const selectorModule = await loadWiFiSelector();
  if (selectorModule) {
    selectorModule.openWiFiSelector({ onStatus: onStatus });
  }
}

// loads the server page's windows ahead of their first use, once the page has gone idle
function preloadFeatureWindows() {
  const preloadAll = () => {
    SERVER_PRELOADS.forEach(loadModule => loadModule.preload());
  };
  if (window.requestIdleCallback) {
    window.requestIdleCallback(preloadAll, { timeout: PRELOAD_WAIT_MS });
  } else {
    setTimeout(preloadAll, PRELOAD_WAIT_MS);
  }
}

// opens the Pixels window: the More... row of the Control menu
async function openPixelsWindow() {
  const pixelsModule = await loadPixels();
  if (pixelsModule) {
    pixelsModule.openPixelsWindow();
  }
}

// The whole page's markup for a model. The server's PAGE_NAME is SITE_NAME; a Pi's installer
// sets its brand.txt name in opts.js. A Pi is a LED Pi when its LED module's installer has
// set LED_PI in opts.js, a plain Pi otherwise.
function buildPageHTML(model) {
  const modelName = model.trim();
  serverMode = modelName === SITE_NAME;
  const ledPi = !serverMode && LED_PI;
  const select = {
    isServer: serverMode,
    isLedCapable: serverMode || ledPi
  };
  return [
    '<div id="star-field"></div>',
    topNavTemplate(select),
    navDropdownsTemplate(),
    '<p class="pg-top"></p>',
    mainGridTemplate(select),
    serverMode ? serverOptionsTemplate() : '',
    textScrollTemplate(select),
    '<div id="color-popup"></div>',
    cameraPopupTemplate(),
    '<p class="pg-bottom"></p>'
  ].filter(Boolean).join('\n');
}

// Something was picked that changes a device (reportStatusPick() in dropdowns.js: an
// item in the menu of a button that shows status icons, or of a button drawn with
// statusRefresh, as the scenes' are): the room status is read again soon, so the icons
// show what the pick did, and the pick counts as activity, as a menu's switch keeps its
// click from the page. The reads are booked first, so that the activity beginning after
// idleness does not read at once as well.
function onStatusPick() {
  if (App.roomStateManager) {
    App.roomStateManager.refreshSoon();
  }
  resetActivityTimer();
}

// Every click: reports a pick that changes a device, restarts the activity timer, closes menus unless
// it landed on a button, a bookmark or a .nohide element, then runs the button's handler.
// While a bookmark is being edited, only its window takes clicks.
function handleClicks(event) {
  // before the menus close, which takes a drawn row out of its menu
  reportStatusPick(event.target);
  resetActivityTimer();
  if (App.bookmarks && App.bookmarks.isEditMode()) {
    if (!event.target.closest(".editFav__win")) {
      return;
    }
  } else if (!event.target.closest('.button, .bookmarked__item, .nohide')) {
    removeDropdowns();
  }
  dispatchRegisteredListener(event.target);
}

//// stars twinkle setting ////

// the twinkle level's key, and where the slider starts with nothing saved:
// halfway, full twinkling with the flying stars off
const STARS_LEVEL_KEY = 'stars-twinkle';
const STARS_DEFAULT_LEVEL = 128;

// the kept twinkle level 0-255, or the default
function starsTwinkleLevel() {
  const saved = localStorage.getItem(STARS_LEVEL_KEY);
  if (saved !== null && isNumeric(saved)) {
    return Number(saved);
  }
  return STARS_DEFAULT_LEVEL;
}

// saves the twinkle level and applies it
function setStarsTwinkleLevel(level) {
  localStorage.setItem(STARS_LEVEL_KEY, String(level));
  if (App.starBackground) {
    App.starBackground.setLevel(level);
  }
}

// Browser-side settings for 'chk' and 'chkslider' menu rows, by the name in the row's
// first column; a 'chkslider' setting also names its thumb's icons.
const WWW_SETTINGS = {
  'stars': {
    get: () => starsTwinkleLevel(),
    set: (level) => setStarsTwinkleLevel(level),
    icons: SLIDER_ICONS.twinkle
  }
};

//// activity timeout ////

// restarts the timer that pauses the page's services when idle
function resetActivityTimer() {
  activityBegin();
  clearTimeout(App.activityTimeout);
  App.activityTimeout = setTimeout(activityStop, TIMEOUT_INTERVAL * 1000);
}

// Resumes the services on activity: the room status and the open thermostat and VMs
// windows' reads (a window not loaded is not open). The stars run on through idleness:
// their animations are the compositor's alone, so they cost nothing to leave running.
function activityBegin() {
  if (App.roomStateManager) {
    App.roomStateManager.showRoomState();
  }
  const thermoModule = loadThermo.loaded();
  if (thermoModule) {
    thermoModule.resumeThermoRefresh();
  }
  const vmsModule = loadVmsWindow.loaded();
  if (vmsModule) {
    vmsModule.resumeVmsRefresh();
  }
}

// pauses the services when idle
function activityStop() {
  if (App.roomStateManager) {
    App.roomStateManager.hideRoomState();
  }
  const thermoModule = loadThermo.loaded();
  if (thermoModule) {
    thermoModule.pauseThermoRefresh();
  }
  const vmsModule = loadVmsWindow.loaded();
  if (vmsModule) {
    vmsModule.pauseVmsRefresh();
  }
}

//// dropdowns ////

// closes the menus other modules own, when removeDropdowns() closes the rest
function closePageMenus() {
  if (App.bookmarks) {
    App.bookmarks.close();
  }
  if (App.weatherWidget) {
    App.weatherWidget.closeMenu();
  }
}

// a room menu row was picked: draws the room and reads its devices
function pickRoom(roomKey) {
  selectRoom(roomKey);
  // read here, so a swipe's rest still to come need not read it again
  if (App.roomSwipe) {
    App.roomSwipe.cancelRest();
  }
  if (App.roomStateManager) {
    App.roomStateManager.restartRoomState();
  }
}

// The room step places from the one on screen in ROOM_CONFIGS order, wrapping round:
// neighbourRoomKey(1) on the bathroom is 'lr', neighbourRoomKey(-1) on the living room 'bthr'.
function neighbourRoomKey(step) {
  const roomKeys = Object.keys(ROOM_CONFIGS);
  const roomCount = roomKeys.length;
  const currentPlace = roomKeys.indexOf(App.currentRoom);
  const steppedPlace = currentPlace + step;
  const wrappedRemainder = steppedPlace % roomCount;
  const positivePlace = wrappedRemainder + roomCount;
  const wrappedPlace = positivePlace % roomCount;
  return roomKeys[wrappedPlace];
}

// A turn of the room selector landed: draws the room at once. Its devices are read only
// once the swiping stops (restOnRoom()). The status refresh is left armed: stopping it
// would let any click meanwhile start a read (activityBegin()).
function turnRoom(step) {
  selectRoom(neighbourRoomKey(step));
}

// The swiping stopped on a room: reads its devices, and counts the swipe as activity.
// The read goes first, so the activity timer's own read finds one running.
function restOnRoom() {
  if (App.roomStateManager) {
    App.roomStateManager.restartRoomState();
  }
  resetActivityTimer();
}

// what dropdowns.js's rows and close need from the page
configureMenus({
  closePageMenus: closePageMenus,
  roomConfig: (roomKey) => ROOM_CONFIGS[roomKey],
  onRoomPicked: pickRoom,
  openTextScroll: openTextScroll,
  browserSetting: (settingName) => WWW_SETTINGS[settingName]
});

// the room selector: a menu of the other rooms
function openRoomDropdown() {
  const menuname = 'main-room-dropdown';
  if (!openDropdown(menuname)) {
    return;
  }
  let menuDataString = "";
  for (const [roomKey, config] of Object.entries(ROOM_CONFIGS)) {
    if (roomKey !== App.currentRoom) {
      menuDataString += menuRow(roomKey, 'room', config.name);
    }
  }
  drawMenu(menuDataString, menuname);
}

// Puts a room's icon and name on an icon and a label, either of which may be missing.
function showRoomIdentity(iconId, labelId, config) {
  const icon = document.getElementById(iconId);
  if (icon) {
    icon.className = config.icon || '';
    icon.style.display = config.icon ? 'inline-block' : 'none';
  }
  const label = document.getElementById(labelId);
  if (label) label.textContent = config.name;
}

// draws a room's grid and saves the choice; an unknown room falls back to the first
function selectRoom(_mode) {
  if (!ROOM_CONFIGS[_mode]) {
    _mode = Object.keys(ROOM_CONFIGS)[0];
  }
  const config = ROOM_CONFIGS[_mode];
  const container = document.getElementById('room-grid-container');
  if (container) {
    // closes the outgoing room's menus (their switches hold window listeners)
    removeDropdowns();
    container.innerHTML = config.template();
  }
  showRoomIdentity(null, 'current-room-label', config);
  showRoomIdentity('room-group-icon', 'room-group-label', config);
  showRoomIdentity('room-onoff-icon', null, config);
  App.currentRoom = _mode;
  localStorage.setItem("ctls-mode", _mode);
}

// the Pi menu's Home row: back to the server's page
function GoToHomePage() {
  window.location = HOME_PAGE_URL;
}

//// page templates ////

// the top bar
function topNavTemplate(f) {
  return `
<div class="topnav nohide">
  <div id="topnav-left">
    <a id="btn-mainmenu" class="nav-icon">
      <i class="fad fa-list"></i>
    </a>
    ${f.isServer ? `
    <a id="btn-show-bookmarks" class="nav-icon">
      <i class="fad fa-star"></i>
    </a>` : ''}
  </div>
  ${f.isServer ? '' : `
  <div id="topnav-right">
    <a id="wifi_anchor" class="nav-icon">
    </a>
  </div>`}
  ${f.isServer ? `
  <div id="room_center">
    <a id="room_anchor">
      ${roomCubeTemplate(Object.values(ROOM_CONFIGS).map(config => config.name))}
    </a>
  </div>
  <div id="topnav-right">
    <a id="weather_anchor" class="nav-icon">
    </a>
  </div>` : ''}
</div>`;
}
registerListeners({
  'btn-mainmenu':        () => App.mainMenu && App.mainMenu.showMenu(),
  'btn-show-bookmarks':  () => showBookmarks(),
  'room_anchor':         () => openRoomDropdown(),
  'btn-add-bookmark':    () => App.bookmarks && App.bookmarks.addBookmark(),
  'wifi_anchor':         () => App.wifiNavIcon && App.wifiNavIcon.press()
});

// The menus' containers; MainMenu fills mainmenu with its own rows. wifi-menu is a Pi's
// network icon's (Ethernet connected.).
function navDropdownsTemplate() {
  return `
<div class="nav_dd_left">
  <div class="dd-content dd-menu" id="mainmenu"></div>
  <div class="dd-content dd-menu" id="bookmarks"></div>
  <div class="dd-content dd-menu" id="main-room-dropdown"></div>
</div>
<div class="nav_dd_right">
  <div class="dd-content dd-menu" id="wifi-menu"></div>
</div>`;
}
registerListeners({
  'btn-about':   () => App.mainMenu && App.mainMenu.aboutPrompt(),
  'btn-home-pi': () => GoToHomePage()
});

// the main grid (server + LED Pi): the server-only APT group, Pixels, then the
// server-only room group
function mainGridTemplate(f) {
  if (!f.isLedCapable) return '';
  return `
<div>
  <div class="grid">
    ${f.isServer ? roomControlsTemplate() : ''}
    <fieldset class="btn-group">
      <div class="btn-group-label"><i class="fad fa-stars"></i><span>Pixels</span></div>
      ${gridButtonTemplate({
        buttonId: 'btn-ledcolorprompt',
        icon: 'fad fa-palette',
        label: 'Picker'
      })}
      ${dropdownButtonTemplate({
        buttonId: 'btn-power-fc_leds',
        icon: 'fad fa-stars',
        label: 'Controls',
        textId: 'fc_leds-text',
        spinnerId: 'fc_leds-spinner',
        menuId: 'fc_leds-menu',
        menuContent: `
          <a id="btn-cmd-leds-off"> Off<i class="fad fa-toggle-off"></i></a>
          <a id="btn-cmd-leds-pause"> Pause<i class="fad fa-pause"></i></a>`
      })}
      ${dropdownButtonTemplate({
        buttonId: 'btn-ledeffectmenu',
        icon: 'fad fa-film',
        label: 'Effects',
        menuId: 'ledeffectmenu',
        menuClass: 'dd-button'
      })}
    </fieldset>
    ${f.isServer ? `
    <fieldset class="btn-group" id="room-group">
      <div class="btn-group-label"><i id="room-group-icon"></i><span id="room-group-label"></span></div>
      <div id="room-grid-container"></div>
    </fieldset>` : ''}
  </div>
</div>`;
}
registerListeners({
  'btn-ledeffectmenu':     () => showLedEffectMenu(),
  'btn-ledcolorprompt':    () => openPixelColors(),
  'btn-power-fc_leds':     () => showPowerMenu('leds', 'fc_leds'),
  'btn-cmd-leds-off':      () => sendLeds('stop'),
  'btn-cmd-leds-pause':    () => sendLeds('pause')
});

// the Colors button: the colour prompt for the LED pixels
async function openPixelColors() {
  const colorPromptModule = await loadColorPrompt();
  if (colorPromptModule) {
    colorPromptModule.openColorPrompt('leds', 'color', 'set pixels color');
  }
}

// the On and Off rows of the three APT menus
function onOffRowsTemplate(onRowId, offRowId) {
  return `
    <a id="${onRowId}"> On<i class="fad fa-toggle-on"></i></a>
    <a id="${offRowId}"> Off<i class="fad fa-toggle-off"></i></a>`;
}

// The rooms the temperature window can read, in ROOM_CONFIGS order: those whose config
// has a climate. -> [LIVING_ROOM_CONFIG, BEDROOM_CONFIG]
function climateRoomConfigs() {
  const allRooms = Object.values(ROOM_CONFIGS);
  return allRooms.filter(roomConfig => roomConfig.climate);
}

// The server-only APT group. The Room button shows the room on screen's icon, which
// selectRoom() sets; it is drawn with the first room's until then.
// The scene buttons (Lights, Room, All Rooms) show no status icon, yet a scene changes
// the room's devices, so each is drawn with statusRefresh: a pick in its menu has the
// room's status read again soon.
function roomControlsTemplate() {
  const firstRoomConfig = Object.values(ROOM_CONFIGS)[0];
  return `
<div>
  <p class="grid-sep"></p>
  <fieldset class="btn-group">
  <div class="btn-group-label"><i class="fad fa-home"></i><span>APT</span></div>
  ${dropdownButtonTemplate({
    buttonId: 'btn-menu-lightmenu',
    icon: 'fad fa-lightbulb-on',
    label: 'Lights',
    menuId: 'lightmenu',
    menuClass: 'dd-button',
    statusRefresh: true,
    menuContent: onOffRowsTemplate('btn-cmd-lightson', 'btn-cmd-lightsoff')
  })}
  ${dropdownButtonTemplate({
    buttonId: 'btn-menu-allmenu',
    icon: firstRoomConfig.icon,
    iconId: 'room-onoff-icon',
    label: 'Room',
    menuId: 'allmenu',
    menuClass: 'dd-button',
    statusRefresh: true,
    menuContent: onOffRowsTemplate('btn-room-on', 'btn-room-off')
  })}
  ${dropdownButtonTemplate({
    buttonId: 'btn-menu-pwrmenu',
    icon: 'fas fa-bolt',
    label: 'All Rooms',
    menuId: 'pwrmenu',
    menuClass: 'dd-button',
    statusRefresh: true,
    menuContent: onOffRowsTemplate('btn-power-on', 'btn-power-off')
  })}
  <p class="grid-sep"></p>
  ${gridButtonTemplate({
    buttonId: 'btn-yt-link',
    icon: 'fab fa-youtube',
    label: 'YouTube'
  })}
  ${gridButtonTemplate({
    buttonId: 'btn-show-temphumid',
    label: hvacButtonLabel()
  })}
  ${gridButtonTemplate({
    buttonId: 'btn-media-link',
    icon: 'fad fa-mp3-player',
    label: 'Media'
  })}
  <p class="grid-sep"></p>
  ${gridButtonTemplate({
    buttonId: 'btn-open-cam',
    icon: 'fad fa-door-open',
    label: 'Doorway'
  })}
  ${gridButtonTemplate({
    buttonId: 'btn-open-svr',
    icon: 'fad fa-server',
    label: 'Server'
  })}
  ${gridButtonTemplate({
    buttonId: 'btn-lists',
    icon: 'fad fa-list-ol',
    label: 'Lists'
  })}
  </fieldset>
</div>`;
}
registerListeners({
  'btn-media-link':     () => GoToExtPage(EXT_PAGES.media),
  'btn-yt-link':        () => GoToExtPage(EXT_PAGES.youtube),
  'btn-lists':          () => showLists(),
  'btn-menu-allmenu':   () => openDropdown('allmenu'),
  'btn-menu-pwrmenu':   () => openDropdown('pwrmenu'),
  'btn-power-on':       () => sendCmd(SCENES_ROUTE, 'all-on'),
  'btn-power-off':      () => sendCmd(SCENES_ROUTE, 'all-off'),
  'btn-room-on':        () => sendRoomScene('on'),
  'btn-room-off':       () => sendRoomScene('off'),
  'btn-show-temphumid': () => openTemperatureWindow(),
  'btn-menu-lightmenu': () => openDropdown('lightmenu'),
  'btn-cmd-lightson':   () => sendRoomScene('lights-on'),
  'btn-cmd-lightsoff':  () => sendRoomScene('lights-off'),
  'btn-open-cam':       () => openCamWindow(),
  'btn-open-svr':       () => openServerWindow()
});

//// HVAC button ////

// The HVAC button's three icons, all black while nothing runs: the flame lit while
// heating, the snowflake while cooling, the fan while it runs alone. On an error or a
// fault the fan's place holds a red alert.
const HVAC_ICON_CLASS = 'large__icon hvac__icon';
const HVAC_HEAT_ICON_ID = 'hvac__heat-icon';
const HVAC_COOL_ICON_ID = 'hvac__cool-icon';
const HVAC_FAN_ICON_ID = 'hvac__fan-icon';
const HVAC_FAN_ICON = 'fad fa-fan';
const HVAC_ALERT_ICON = 'fad fa-exclamation-triangle';

// the HVAC button's icons, as nothing runs until the first room status says otherwise
function hvacButtonLabel() {
  return `<i class="${HVAC_ICON_CLASS} fad fa-fire-alt" id="${HVAC_HEAT_ICON_ID}"></i>
      <i class="${HVAC_ICON_CLASS} fad fa-snowflake" id="${HVAC_COOL_ICON_ID}"></i>
      <i class="${HVAC_ICON_CLASS} ${HVAC_FAN_ICON}" id="${HVAC_FAN_ICON_ID}"></i>`;
}

// The thermostat's running codes (0 idle, 1 heating, 2 cooling, 3 fan only) as the
// HVAC button's states
const HVAC_RUNNING_STATES = {
  0: 'off',
  1: 'heat',
  2: 'cool',
  3: 'fan'
};

// The sensor codes that are a fault: 2 startup lockout, 3 stale, 4 failed. Starting (1)
// is the first 60 s after the thermostat boots, so it is not one.
const HVAC_SENSOR_FAULTS = [2, 3, 4];

// What the HVAC button shows for a room status's HVAC field, or null when the room
// status failed: 'off', 'heat', 'cool', 'fan' or 'error'.
// hvac: { running, sensor, reply } from the API, running 0 idle, 1 heating, 2 cooling,
// 3 fan only, sensor 0 ok, 1 starting, 2 startup lockout, 3 stale, 4 failed; both null
// with the thermostat's answer in reply when it sent no status (offline, refused).
// A sensor fault shows as an error, as the thermostat window shows it in the mode's
// place, and so does a running code the page does not know.
// hvacButtonState({ running: 1, sensor: 0, reply: null }) -> 'heat'
// hvacButtonState({ running: 1, sensor: 4, reply: null }) -> 'error'
function hvacButtonState(hvac) {
  if (hvac === null) {
    return 'error';
  }
  const sensorFault = HVAC_SENSOR_FAULTS.includes(hvac.sensor);
  if (sensorFault === true) {
    return 'error';
  }
  const runningState = HVAC_RUNNING_STATES[hvac.running];
  if (runningState === undefined) {
    return 'error';
  }
  return runningState;
}

// Lights the HVAC button's icons for a state from hvacButtonState(): showHvacState('cool')
function showHvacState(state) {
  const heatIcon = document.getElementById(HVAC_HEAT_ICON_ID);
  const coolIcon = document.getElementById(HVAC_COOL_ICON_ID);
  const fanIcon = document.getElementById(HVAC_FAN_ICON_ID);
  if (!heatIcon || !coolIcon || !fanIcon) {
    return;
  }
  heatIcon.classList.toggle('is-heat', state === 'heat');
  coolIcon.classList.toggle('is-cool', state === 'cool');
  let fanIconClass = `${HVAC_ICON_CLASS} ${HVAC_FAN_ICON}`;
  if (state === 'fan') {
    fanIconClass = `${fanIconClass} is-fan`;
  } else if (state === 'error') {
    fanIconClass = `${HVAC_ICON_CLASS} ${HVAC_ALERT_ICON} is-fault`;
  }
  fanIcon.className = fanIconClass;
}

// a room status's HVAC field (null when the read failed) onto the HVAC button
function onRoomStatusHvac(hvac) {
  showHvacState(hvacButtonState(hvac));
}

// the temperature / humidity button
async function openTemperatureWindow() {
  const thermoModule = await loadThermo();
  if (thermoModule) {
    thermoModule.openThermoWindow(climateRoomConfigs());
  }
}

// the text scroller's menus: [row id suffix, label, the value a row sets]
const TEXT_SCROLL_COLORS = [['1', 'Green', '00FF00'], ['2', 'Red', 'FF0000'], ['3', 'Blue', '0000FF'],
  ['4', 'Orange', 'FFA500'], ['5', 'Purple', 'A020F0'], ['6', 'Yellow', 'FFCC00'], ['7', 'White', 'FFFFFF']];
const TEXT_SCROLL_FONTS = [['8x8', 'Large', '8x8'], ['5x7', 'Small', '5x7'], ['3x5', 'Narrow', '3x5']];
const TEXT_SCROLL_SPEEDS = [['slowest', 'Slowest', '3.0'], ['slow', 'Slow', '9.0'], ['normal', 'Normal', '12.0'],
  ['fast', 'Fast', '15.0'], ['fastest', 'Fastest', '20.0']];
const TEXT_SCROLL_BUTTON_CLASS = 'button__sml';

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

// the LED text scroller window (server + LED Pi)
function textScrollTemplate(f) {
  if (!f.isLedCapable) return '';
  return `
<div>
  <div class="textscroll__prompt prompt_win">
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
      buttonClass: TEXT_SCROLL_BUTTON_CLASS
    })}
    ${gridButtonTemplate({
      buttonId: 'btn-ts-send',
      icon: 'fad fa-upload',
      buttonClass: TEXT_SCROLL_BUTTON_CLASS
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

// the camera window, on the page from the start; CameraView fills and shows it
function cameraPopupTemplate() {
  return `
<div class="popup-win" id="cam-popup">
  <div class="popup-ctn">
    <div id="cam-stage">
      <video id="cam-video" muted autoplay playsinline disablepictureinpicture></video>
      <div id="cam-status"></div>
    </div>
    <div class="popup-actions">
      ${closeButtonTemplate({
        buttonId: 'btn-cam-close',
        onClose: () => closePopup(),
        buttonClass: 'button_left_txtwin'
      })}
      ${gridButtonTemplate({
        buttonId: 'btn-cam-fullscreen',
        label: 'Fullscreen',
        buttonClass: 'button_right_txtwin'
      })}
    </div>
  </div>
</div>`;
}

// the camera window's buttons
registerListeners({
  'btn-cam-fullscreen': () => App.cameraView.toggleFullscreen()
});

/////// LEDScroll ///////

// writes the scroller's font and speed into its title, and its colour into the dot after
// them: "TEXTSCROLL · 8X8 · 12.0X ●"
function setTextScrollTitle() {
  const title = document.getElementById('textScrollTitle');
  const [color, font, speed] = App.ledScrollData;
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
function openTextScroll() {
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
  App.ledScrollData[field] = value;
  setTextScrollTitle();
}

// sends the box's text to the LEDs as base64 of message|color|font|speed
function sendTextScroll() {
  const textbox = document.getElementById('textScrollBox');
  const message = cleanString(textbox.value.replaceAll("|", "-"));
  if (message === null || message == "") {
    textbox.placeholder = "Message cannot be empty";
    return;
  }
  textbox.placeholder = "Sending message..";
  textbox.value = '';
  const [color, font, speed] = App.ledScrollData;
  const commands = `${message}|${color}|${font}|${speed}`;
  sendLeds('textscroll', base64URLSafeEncode(commands)).then((data) => {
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

//// Lists Window ////

// opens the lists window, or closes it when open
function showLists() {
  removeDropdowns();
  singleFlight(openingWindows, 'lists', async () => {
    const listsModule = await loadLists();
    if (!listsModule) {
      return;
    }
    if (!App.lists) {
      App.lists = new listsModule.default();
    }
    App.lists.activate();
  });
}

//// Bookmarks Menu ////

// star button: toggles the bookmarks menu
function showBookmarks() {
  singleFlight(openingWindows, 'bookmarks', async () => {
    // a menu opened or a press elsewhere while it loaded stands
    const token = beginMenuRequest();
    const bookmarksModule = await loadBookmarks();
    if (!bookmarksModule || !menuRequestCurrent(token)) {
      return;
    }
    if (!App.bookmarks) {
      App.bookmarks = new bookmarksModule.default();
    }
    App.bookmarks.toggle();
  });
}

// Server button: the options window, over nothing else
function openServerWindow() {
  closePopup();
  openServerOptions();
}

// Doorway button: the camera's live stream
async function openCamWindow() {
  closePopup();
  const openCount = cameraOpenCount;
  const cameraModule = await loadCamera();
  if (!cameraModule || openCount !== cameraOpenCount) {
    return;
  }
  if (!App.cameraView) {
    App.cameraView = new cameraModule.default('doorway');
  }
  App.cameraView.open();
}

// closes the camera window and the Server options window, so the
// one opened shows alone
function closePopup() {
  cameraOpenCount += 1;
  closeServerWindows();
  setDisplayById("cam-popup", "none");
  if (App.cameraView) {
    App.cameraView.close();
  }
}

//// teardown ////

// ends one service on App and drops it, if it is running
function endService(serviceName, endMethod) {
  const service = App[serviceName];
  if (service) {
    service[endMethod]();
    App[serviceName] = null;
  }
}

// Ends every running service, handing back any bookmark edit lock first.
App.destroyAll = function() {
  console.log("shutting down...");
  clearTimeout(App.activityTimeout);
  clearPopupTimer();
  clearVolumePopupTimer();
  if (App.bookmarks) App.bookmarks.unloadBeacon();
  // the lists' beacons go before dispose(): dispose() takes the lists' own pagehide
  // listener down mid-dispatch, so that listener never runs from this event
  if (App.lists) App.lists.handleUnload();
  destroyActiveSwitches();
  endService('roomSwipe', 'destroy');
  endService('roomStateManager', 'destroy');
  endService('starBackground', 'destroy');
  endService('lists', 'dispose');
  endService('uploader', 'destroy');
  endService('colorPrompt', 'destroy');
  closeBathroomSettings();
  // not loaded means not open
  const thermoModule = loadThermo.loaded();
  if (thermoModule) {
    thermoModule.closeThermoWindow();
  }
  const pixelsModule = loadPixels.loaded();
  if (pixelsModule) {
    pixelsModule.closePixelsWindow();
  }
  const lanScanModule = loadLanScanner.loaded();
  if (lanScanModule) {
    lanScanModule.closeLanScanner();
  }
  const backupModule = loadBackupWizard.loaded();
  if (backupModule) {
    backupModule.closeBackupWizard();
  }
  const vmsModule = loadVmsWindow.loaded();
  if (vmsModule) {
    vmsModule.closeVmsWindow();
  }
  const disksModule = loadDisksWindow.loaded();
  if (disksModule) {
    disksModule.closeDisksWindow();
  }
  const upsModule = loadUpsWindow.loaded();
  if (upsModule) {
    upsModule.closeUpsWindow();
  }
  const pveStatusModule = loadPveStatusWindow.loaded();
  if (pveStatusModule) {
    pveStatusModule.closePveStatusWindow();
  }
  const wifiModule = loadWiFiSelector.loaded();
  if (wifiModule) {
    wifiModule.closeWiFiSelector();
  }
  endService('wifiNavIcon', 'destroy');
  endService('bookmarks', 'close');
  endService('cameraView', 'close');
  endService('weatherWidget', 'remove');
};

// On pagehide, not beforeunload, which iOS Safari never fires (so a bookmark edit lock
// was never handed back there) and which keeps a page out of Firefox's back / forward
// cache.
window.addEventListener('pagehide', () => {
  App.destroyAll();
});

// A page the browser kept in its back / forward cache comes back with its services
// ended, so it starts again.
window.addEventListener('pageshow', (event) => {
  if (event.persisted === true) {
    window.location.reload();
  }
});
