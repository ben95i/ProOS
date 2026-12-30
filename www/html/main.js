// Automate - page entry. Draws the page for this device model, runs every button
// through one delegated click listener, and owns the page-level windows and teardown.
// by Ben Provenzano III

import { sendCmd, isNumeric,
  TIMEOUT_INTERVAL, setDisplayById, menuRow, registerListeners,
  dispatchRegisteredListener, gridButtonTemplate, closeButtonTemplate, dropdownButtonTemplate,
  statusScopeAttribute, GoToExtPage, onDemandModule, singleFlight } from './core/utils.js';
import { clearVolumePopupTimer } from './core/volctrl.js';
import { clearPopupTimer, installErrorHandlers } from './core/error.js';
import { installWindowStack } from './core/windows.js';
import { LED_PI, SITE_NAME, PAGE_NAME, HOME_PAGE_URL, EXT_PAGES } from './core/opts.js';
import { configureMenus, removeDropdowns, openDropdown, drawMenu,
  destroyActiveSwitches, beginMenuRequest, menuRequestCurrent,
  showLedEffectMenu, showPowerMenu, sendLeds, SLIDER_ICONS, reportStatusPick } from './core/dropdowns.js';
import { textScrollTemplate, openTextScroll } from './apps/txtscroll.js';
import { LIVING_ROOM_CONFIG } from './rooms/livingrm.js';
import { BEDROOM_CONFIG } from './rooms/bedrm.js';
import { BATHROOM_CONFIG, closeBathroomSettings } from './rooms/bathrm.js';
import { serverOptionsTemplate, openServerOptions, closeServerWindows,
  loadLanScanner, loadBackupWizard, loadVmsWindow, loadDisksWindow, loadUpsWindow,
  loadPveStatusWindow } from './apps/server.js';
import RoomStateManager, { ROOM_STATUS_SCOPE } from './rooms/roomstate.js';
import PixelsStateManager, { PIXELS_STATUS_SCOPE,
  PIXELS_STATUS_IDS } from './apps/pixelstatus.js';
import RoomSwipe, { roomCubeTemplate } from './rooms/roomswipe.js';
import AnimatedBackground from './core/stars.js';
import MainMenu from './core/mainmenu.js';
import WeatherWidget from './apps/weather.js';
import { WiFiNavIcon } from './apps/wifistatus.js';

// The feature windows, loaded by their first use. A server page loads them once it is idle
// (preloadFeatureWindows()), so a press does not wait on the network; a Pi loads only what
// it opens.
const loadHvac = onDemandModule(() => import('./rooms/hvac.js'), 'the temperature window');
const loadPixels = onDemandModule(() => import('./apps/pixelsctrl.js'), 'the Pixels window');
const loadColorPrompt = onDemandModule(() => import('./core/colorprompt.js'), 'the colour picker');
const loadLists = onDemandModule(() => import('./apps/lists.js'), 'the lists window');
const loadBookmarks = onDemandModule(() => import('./apps/bookmarks.js'), 'the bookmarks menu');
const loadCamera = onDemandModule(() => import('./apps/camera.js'), 'the camera window');
// a Pi's Wi-Fi selector, opened by its top bar icon; never on the server page
const loadWiFiSelector = onDemandModule(() => import('./apps/wifisel.js'), 'the Wi-Fi selector');
const SERVER_PRELOADS = [loadHvac, loadPixels, loadColorPrompt, loadLists, loadBookmarks, loadCamera,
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
// true on a page that draws the Pixels group: the server's and a LED Pi's
let ledCapable = false;
window.App = {
  starBackground: null,
  roomStateManager: null,
  pixelsStateManager: null,
  roomSwipe: null,
  weatherWidget: null,
  uploader: null,
  lists: null,
  bookmarks: null,
  cameraView: null,
  colorPrompt: null,
  bathroomSettings: null,
  hvacWindow: null,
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
  activityTimeout: null
};

// The page's scale on phones and tablets. A mobile browser lays the page out at the width
// its viewport tag names, then scales that width to the screen, so the width chosen here
// is the page's scale. A desktop browser ignores the tag and shows the page at its own size.
// The narrowest the page is laid out, in CSS px: the three-button groups (465px) and a
// margin. A screen with fewer points across (a phone) shows this width edge to edge when
// held upright. The viewport tag in index.html names the same width, so an upright phone
// starts at its scale.
const MOBILE_PAGE_WIDTH = 490;
// A screen with at least that many points across (a tablet): one CSS px per point.
const NATIVE_VIEWPORT = 'width=device-width, initial-scale=1, shrink-to-fit=no';

// The viewport tag's content for this screen, as it is held now. The scale is the
// screen's short side over MOBILE_PAGE_WIDTH, and stays the same when the device turns.
// A 390 x 844 phone: 'width=490, …' upright, 'width=1060, …' sideways. Null while the
// browser reports no screen size (0 x 0, as a page loaded out of view can be), which
// would work out as a width of NaN. iOS keeps screen.width and screen.height as they are
// upright, so the screen's own orientation says whether it is held sideways; a browser
// without one is laid out as upright.
function viewportContent() {
  const shortSide = Math.min(window.screen.width, window.screen.height);
  const longSide = Math.max(window.screen.width, window.screen.height);
  const screenSizeKnown = Number.isFinite(shortSide) && Number.isFinite(longSide) && shortSide > 0;
  if (!screenSizeKnown) {
    return null;
  }
  if (shortSide >= MOBILE_PAGE_WIDTH) {
    return NATIVE_VIEWPORT;
  }
  const pageScale = shortSide / MOBILE_PAGE_WIDTH;
  const screenOrientation = window.screen.orientation;
  let screenWidth = shortSide;
  if (screenOrientation && screenOrientation.type.startsWith('landscape')) {
    screenWidth = longSide;
  }
  const layoutWidth = Math.round(screenWidth / pageScale);
  return `width=${layoutWidth}, shrink-to-fit=no`;
}

// Writes the viewport tag when its content has to change, and leaves it as it is while
// the screen size is not known. The content comes from the screen alone, never from the
// page's own size, so the resize it causes changes nothing.
function applyViewport() {
  const viewportTag = document.querySelector('meta[name="viewport"]');
  const content = viewportContent();
  if (content === null) {
    return;
  }
  if (viewportTag.getAttribute('content') !== content) {
    viewportTag.setAttribute('content', content);
  }
}

// Sets the page's scale for this device and keeps it as the device is turned (a turn
// resizes the page). Called once, before the page is drawn.
function installViewportScale() {
  applyViewport();
  window.addEventListener('resize', applyViewport);
}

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

// starts what the page runs: the server's services, the Pixels' status, stars and timers
function loadFeatures() {
  if (serverMode) {
    serverFeatures();
  } else {
    piFeatures();
  }
  if (ledCapable) {
    pixelsFeatures();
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
  // the Pixels window reaches every LED host through the server's API
  configureMenus({ openPixels: openPixelsWindow });
  preloadFeatureWindows();
}

// starts the status of the Pixels buttons, on a page that draws them (the server's and
// a LED Pi's); the activity timer starts its reads, beside the room's
function pixelsFeatures() {
  App.pixelsStateManager = new PixelsStateManager();
}

// The statuses this page keeps current on its buttons' status icons, each read on its
// own: the room's (server only) and the Pixels' (server and LED Pi); none on a plain Pi.
function statusManagers() {
  const managers = [App.roomStateManager, App.pixelsStateManager];
  return managers.filter(manager => manager !== null);
}

// has the Pixels' status read again soon: something changed what the pixels show
function refreshPixelsStatus() {
  onStatusPick(PIXELS_STATUS_SCOPE);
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
  ledCapable = serverMode || ledPi;
  const select = {
    isServer: serverMode,
    isLedCapable: ledCapable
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
// statusRefresh, as the scenes' are): its status is read again soon, so the icons show
// what the pick did, and the pick counts as activity, as a menu's switch keeps its click
// from the page. scope is the status scope the pick was in, whose status alone is read
// ('room', 'pixels'), or null for a pick outside every scope, which has them all read:
// a scene changes the room's devices and can stop the pixels. The reads are booked
// first, so that the activity beginning after idleness does not read at once as well.
// onStatusPick('pixels'); onStatusPick(null)
function onStatusPick(scope) {
  statusManagers().forEach(manager => {
    if (scope === null || manager.scope === scope) {
      manager.refreshSoon();
    }
  });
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

// Resumes the services on activity: the room's and the Pixels' status, each with a
// request of its own so neither waits for the other, and the open thermostat and VMs
// windows' reads (a window not loaded is not open). The stars run on through idleness:
// their animations are the compositor's alone, so they cost nothing to leave running.
function activityBegin() {
  statusManagers().forEach(manager => manager.showStatus());
  const hvacModule = loadHvac.loaded();
  if (hvacModule) {
    hvacModule.resumeHvacRefresh();
  }
  const vmsModule = loadVmsWindow.loaded();
  if (vmsModule) {
    vmsModule.resumeVmsRefresh();
  }
}

// pauses the services when idle
function activityStop() {
  statusManagers().forEach(manager => manager.hideStatus());
  const hvacModule = loadHvac.loaded();
  if (hvacModule) {
    hvacModule.pauseHvacRefresh();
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
    App.roomStateManager.restartStatus();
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
    App.roomStateManager.restartStatus();
  }
  resetActivityTimer();
}

// what dropdowns.js's rows and close need from the page
configureMenus({
  closePageMenus: closePageMenus,
  roomConfig: (roomKey) => ROOM_CONFIGS[roomKey],
  onRoomPicked: pickRoom,
  openTextScroll: openTextScroll,
  browserSetting: (settingName) => WWW_SETTINGS[settingName],
  onStatusPick: onStatusPick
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
// server-only room group. The Pixels group and the room group are a status scope each,
// so each status paints its own buttons' status icons (pixelstatus.js, roomstate.js).
// The Pixels buttons show what every LED host's pixels show: Picker a green dot while
// any shows a colour, Controls a dot green while any shows an effect (running or
// paused), black while every host is off and red when a host cannot be read, Effects
// a play while any runs an effect.
function mainGridTemplate(f) {
  if (!f.isLedCapable) return '';
  return `
<div>
  <div class="grid">
    ${f.isServer ? roomControlsTemplate() : ''}
    <fieldset class="btn-group" ${statusScopeAttribute(PIXELS_STATUS_SCOPE)}>
      <div class="btn-group-label"><i class="fad fa-stars"></i><span>Pixels</span></div>
      ${gridButtonTemplate({
        buttonId: 'btn-ledcolorprompt',
        icon: 'fad fa-palette',
        label: 'Picker',
        statusIds: [PIXELS_STATUS_IDS.color],
        statusKind: 'marker'
      })}
      ${dropdownButtonTemplate({
        buttonId: 'btn-power-fc_leds',
        icon: 'fad fa-stars',
        label: 'Controls',
        textId: 'fc_leds-text',
        spinnerId: 'fc_leds-spinner',
        menuId: 'fc_leds-menu',
        statusIds: [PIXELS_STATUS_IDS.lit],
        menuContent: `
          <a id="btn-cmd-leds-off"> Off<i class="fad fa-toggle-off"></i></a>
          <a id="btn-cmd-leds-pause"> Pause<i class="fad fa-pause"></i></a>`
      })}
      ${dropdownButtonTemplate({
        buttonId: 'btn-ledeffectmenu',
        icon: 'fad fa-film',
        label: 'Effects',
        menuId: 'ledeffectmenu',
        menuClass: 'dd-button',
        statusIds: [PIXELS_STATUS_IDS.effects],
        statusKind: 'playback'
      })}
    </fieldset>
    ${f.isServer ? `
    <fieldset class="btn-group" id="room-group" ${statusScopeAttribute(ROOM_STATUS_SCOPE)}>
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

// the Picker button: the colour prompt for the LED pixels; each colour sent has the
// Pixels' status read again soon
async function openPixelColors() {
  const colorPromptModule = await loadColorPrompt();
  if (colorPromptModule) {
    colorPromptModule.openColorPrompt('leds', 'color', 'set pixels color', refreshPixelsStatus);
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
  const hvacModule = await loadHvac();
  if (hvacModule) {
    hvacModule.openHvacWindow(climateRoomConfigs());
  }
}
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
  endService('pixelsStateManager', 'destroy');
  endService('starBackground', 'destroy');
  endService('lists', 'dispose');
  endService('uploader', 'destroy');
  endService('colorPrompt', 'destroy');
  closeBathroomSettings();
  // not loaded means not open
  const hvacModule = loadHvac.loaded();
  if (hvacModule) {
    hvacModule.closeHvacWindow();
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
