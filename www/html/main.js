// Automate - page entry. Draws the page for this device model, runs every button
// through one delegated click listener, and owns the room on screen, the activity timer
// and teardown. The top bar is core/topnav.js, the APT group apps/apt.js and the Pixels
// group apps/pixels.js.
// by Ben Provenzano III

import { isNumeric } from './core/utils.js';
import { dispatchRegisteredListener, registerListeners } from './core/buttons.js';
import { SLIDER_ICONS } from './core/widgets.js';
import { clearVolumePopupTimer } from './core/volctrl.js';
import { clearPopupTimer, installErrorHandlers } from './core/error.js';
import { installWindowStack } from './core/windows.js';
import { LED_PI, SITE_NAME, PAGE_NAME, TIMEOUT_INTERVAL } from './core/opts.js';
import { removeDropdowns, destroyActiveSwitches } from './core/dropdowns.js';
import { topNavTemplate, navDropdownsTemplate, setTopNavPage, startTopNav, loadBookmarks,
  loadWiFiSelector } from './core/topnav.js';
import { pixelsGroupTemplate, setPixelsPage, loadColorPrompt, closePixelsWindow,
  PixelsStateManager, PIXELS_STATUS_SCOPE, PIXELS_GROUP_ID } from './apps/pixels.js';
import { groupLabelTemplate, groupHideListeners, setGroupsForRoom } from './core/groups.js';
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

// The feature windows, loaded by their first use, each by the module that opens it.
// A server page loads them once it is idle, so a press does not wait on the network.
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

// The groups the rooms hide themselves, each with the keys of the rooms it is hidden in;
// such a group's state is never kept. See www/CLAUDE.md, *Hiding groups*.
const GROUP_HIDDEN_ROOMS = {
  [PIXELS_GROUP_ID]: [
    BEDROOM_CONFIG.key,
    BATHROOM_CONFIG.key
  ]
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

// The narrowest the page is laid out, in CSS px, which a phone held upright shows edge
// to edge and the viewport tag in index.html also names. See www/CLAUDE.md, *Page scale*.
const MOBILE_PAGE_WIDTH = 490;
// A screen with at least that many points across (a tablet): one CSS px per point.
const NATIVE_VIEWPORT = 'width=device-width, initial-scale=1, shrink-to-fit=no';

// The viewport tag's content for this screen as it is held now, or null while the browser
// reports no screen size. iOS keeps screen.width and screen.height as they are upright, so
// the screen's own orientation says whether it is held sideways.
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

// On a page that draws the Pixels group, hands the group what its buttons take from the
// page and starts the status of its buttons. The activity timer starts its reads.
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


// The whole page's markup for a model: the server's when PAGE_NAME is SITE_NAME, a LED
// Pi's when LED_PI is set in opts.js, a plain Pi's otherwise.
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

// A pick changed a device: the status of its scope is read again soon, or every status
// when scope is null, and the pick counts as activity. The reads are booked first, so
// that activity beginning after idleness does not read at once as well.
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

// Resumes the services on activity: the room's and the Pixels' status and the open
// thermostat and VMs windows' reads. The stars run on through idleness, as their
// animations are the compositor's alone.
function activityBegin() {
  statusManagers().forEach(manager => manager.showStatus());
  loadHvac.ifLoaded('resumeHvacRefresh');
  loadVmsWindow.ifLoaded('resumeVmsRefresh');
}

// pauses the services when idle
function activityStop() {
  statusManagers().forEach(manager => manager.hideStatus());
  loadHvac.ifLoaded('pauseHvacRefresh');
  loadVmsWindow.ifLoaded('pauseVmsRefresh');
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

// Draws a room's grid, hides or shows the groups the rooms hide themselves, and saves
// the choice; an unknown room falls back to the first.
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
  // after the room's icon is on its group, as a hidden group's top bar icon is its own
  setGroupsForRoom(_mode, GROUP_HIDDEN_ROOMS);
  App.currentRoom = _mode;
  localStorage.setItem("ctls-mode", _mode);
}

//// page templates ////

// the room group's id, by which it is hidden and shown again (groups.js)
const ROOM_GROUP_ID = 'room-group';

// The main grid of the server and a LED Pi: the APT group, the Pixels group and the room
// group, whose grid selectRoom() draws. The Pixels group and the room group are a status
// scope each, and on the server page every group can be hidden (groups.js).
function mainGridTemplate(f) {
  if (!f.isLedCapable) return '';
  return `
<div>
  <div class="grid">
    ${f.isServer ? aptGroupTemplate() : ''}
    ${pixelsGroupTemplate({ hideable: f.isServer })}
    ${f.isServer ? `
    <fieldset class="btn-group" id="${ROOM_GROUP_ID}" ${statusScopeAttribute(ROOM_STATUS_SCOPE)}>
      ${groupLabelTemplate({
        groupId: ROOM_GROUP_ID,
        hideable: true,
        iconId: 'room-group-icon',
        textId: 'room-group-label'
      })}
      <div id="room-grid-container"></div>
    </fieldset>` : ''}
  </div>
</div>`;
}

registerListeners(groupHideListeners(ROOM_GROUP_ID));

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
  // the windows loaded on demand: one not loaded is not open
  loadHvac.ifLoaded('closeHvacWindow');
  closePixelsWindow();
  loadLanScanner.ifLoaded('closeLanScanner');
  loadBackupWizard.ifLoaded('closeBackupWizard');
  loadVmsWindow.ifLoaded('closeVmsWindow');
  loadDisksWindow.ifLoaded('closeDisksWindow');
  loadUpsWindow.ifLoaded('closeUpsWindow');
  loadPveStatusWindow.ifLoaded('closePveStatusWindow');
  loadWiFiSelector.ifLoaded('closeWiFiSelector');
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
