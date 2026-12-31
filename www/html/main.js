// Automate - page entry. Draws the page for this device model, runs every button
// through one delegated click listener, and owns the room on screen, the activity timer
// and teardown. The top bar is core/topnav.js, the APT group apps/apt.js and the Pixels
// group apps/pixels.js.
// by Ben Provenzano III

import { isNumeric } from './core/utils.js';
import { dispatchRegisteredListener } from './core/buttons.js';
import { SLIDER_ICONS } from './core/widgets.js';
import { clearVolumePopupTimer } from './core/volctrl.js';
import { clearPopupTimer, installErrorHandlers } from './core/error.js';
import { installWindowStack } from './core/windows.js';
import { LED_PI, SITE_NAME, PAGE_NAME, TIMEOUT_INTERVAL } from './core/opts.js';
import { removeDropdowns, destroyActiveSwitches } from './core/dropdowns.js';
import { topNavTemplate, navDropdownsTemplate, setTopNavPage, startTopNav, loadBookmarks,
  loadWiFiSelector } from './core/topnav.js';
import { pixelsGroupTemplate, setPixelsPage, loadColorPrompt, closePixelsWindow,
  PixelsStateManager, PIXELS_STATUS_SCOPE } from './apps/pixels.js';
import { setStatusPickHandler, reportStatusPick,
  statusScopeAttribute } from './core/status.js';
import { textScrollTemplate, openTextScroll } from './apps/txtscroll.js';
import { LIVING_ROOM_CONFIG } from './apps/livingrm.js';
import { BEDROOM_CONFIG } from './apps/bedrm.js';
import { BATHROOM_CONFIG, closeBathroomSettings } from './apps/bathrm.js';
import { serverOptionsTemplate, loadLanScanner, loadBackupWizard, loadVmsWindow,
  loadDisksWindow, loadUpsWindow, loadPveStatusWindow } from './apps/server.js';
import { aptGroupTemplate, cameraPopupTemplate, onRoomStatusHvac, setAptRooms, loadHvac,
  loadLists, loadCamera } from './apps/apt.js';
import { RoomStateManager, ROOM_STATUS_SCOPE } from './core/rooms.js';
import AnimatedBackground from './core/stars.js';
import MainMenu from './core/mainmenu.js';

// The feature windows, loaded by their first use, each by the module that opens it
// (apt.js, pixels.js, topnav.js, server.js). A server page loads them once it is idle
// (preloadFeatureWindows()), so a press does not wait on the network; a Pi loads only what
// it opens.
const SERVER_PRELOADS = [loadHvac, loadColorPrompt, loadLists, loadBookmarks, loadCamera,
  loadLanScanner, loadBackupWizard, loadVmsWindow, loadDisksWindow, loadUpsWindow,
  loadPveStatusWindow];
// the longest a server page waits for an idle moment before preloading them
const PRELOAD_WAIT_MS = 2000;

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

// the APT group's scenes and thermostat window go by the page's rooms (apt.js)
setAptRooms({
  configs: Object.values(ROOM_CONFIGS),
  currentRoute: currentRoomRoute
});

// the top bar's room selector goes by the page's rooms, and has the page draw the room
// it lands on (topnav.js)
setTopNavPage({
  roomConfigs: ROOM_CONFIGS,
  selectRoom: selectRoom,
  countActivity: resetActivityTimer
});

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
  App.mainMenu = new MainMenu({ isServer: serverMode, starsSetting: STARS_SETTING });
  App.mainMenu.load();
}

// names the page from opts.js and draws its model's markup
function loadPage() {
  App.sysModel = PAGE_NAME;
  document.title = PAGE_NAME;
  document.body.insertAdjacentHTML('afterbegin', buildPageHTML(App.sysModel));
}

// starts what the page runs: the server's services, the top bar's widgets, the Pixels'
// status, stars and timers
function loadFeatures() {
  if (serverMode) {
    serverFeatures();
  }
  startTopNav({ isServer: serverMode });
  if (ledCapable) {
    pixelsFeatures();
  }
  App.starBackground = new AnimatedBackground('star-field', starsTwinkleLevel());
  App.starBackground.activate();
  document.addEventListener('click', handleClicks);
  resetActivityTimer();
}

// starts the server page's own services: the last room, drawn before the top bar's room
// selector starts on it, and the room's status
function serverFeatures() {
  selectRoom(localStorage.getItem("ctls-mode"));
  App.roomStateManager = new RoomStateManager(onRoomStatusHvac, currentRoomRoute);
  preloadFeatureWindows();
}

// On a page that draws the Pixels group (the server's and a LED Pi's): hands the group
// what its buttons take from the page (the text scroller, whether the page has the
// Pixels window, the status read after a colour is sent), and starts the status of its
// buttons; the activity timer starts its reads, beside the room's.
function pixelsFeatures() {
  setPixelsPage({
    openTextScroll: openTextScroll,
    offerPixelsWindow: serverMode,
    onColorSent: refreshPixelsStatus
  });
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

// Something was picked that changes a device (reportStatusPick() in status.js: an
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

// The stars twinkle level as a setting, for the main menu's stars slider (mainmenu.js):
// its read, its write and the slider's thumb icons.
const STARS_SETTING = {
  get: () => starsTwinkleLevel(),
  set: (level) => setStarsTwinkleLevel(level),
  icons: SLIDER_ICONS.twinkle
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

// a pick that changes a device has its status read again soon (status.js)
setStatusPickHandler(onStatusPick);

//// the room on screen ////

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

//// page templates ////

// the main grid (server + LED Pi): the server-only APT group (apt.js), the Pixels group
// (pixels.js), then the server-only room group, whose grid selectRoom() draws. The
// Pixels group and the room group are a status scope each, so each status paints its own
// buttons' status icons (pixels.js, rooms.js).
function mainGridTemplate(f) {
  if (!f.isLedCapable) return '';
  return `
<div>
  <div class="grid">
    ${f.isServer ? aptGroupTemplate() : ''}
    ${pixelsGroupTemplate()}
    ${f.isServer ? `
    <fieldset class="btn-group" id="room-group" ${statusScopeAttribute(ROOM_STATUS_SCOPE)}>
      <div class="btn-group-label"><i id="room-group-icon"></i><span id="room-group-label"></span></div>
      <div id="room-grid-container"></div>
    </fieldset>` : ''}
  </div>
</div>`;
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
  closePixelsWindow();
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
