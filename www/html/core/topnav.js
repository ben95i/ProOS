// Automate - the top bar: its buttons (main menu, bookmarks, room selector, weather, and
// on a Pi the network icon), the containers of its menus, and what each button opens.
// The widgets themselves are their own modules (mainmenu.js, bookmarks.js, weather.js,
// wifistatus.js, and the room selector's cube and swipe in rooms.js); this module draws
// the bar, starts them and binds their buttons. main.js draws the bar into the page,
// hands it the page's rooms (setTopNavPage()) and starts it (startTopNav()).
// by Ben Provenzano III

import { onDemandModule } from './utils.js';
import { singleFlight } from './api.js';
import { registerListeners } from './buttons.js';
import { openDropdown, drawMenu, setPageMenuCloser, beginMenuRequest,
  menuRequestCurrent } from './dropdowns.js';
import { HOME_PAGE_URL } from './opts.js';
import { hiddenGroupIconsTemplate } from './groups.js';
import { RoomSwipe, roomCubeTemplate } from './rooms.js';
import WeatherWidget from '../apps/weather.js';
import { WiFiNavIcon } from '../apps/wifistatus.js';

// The bar's menu and window that load by their first use. main.js loads the bookmarks
// ahead once the server page is idle (SERVER_PRELOADS), and asks loadWiFiSelector whether
// the Wi-Fi selector is loaded, to close it.
export const loadBookmarks = onDemandModule(
  () => import('../apps/bookmarks.js'), 'the bookmarks menu');
// a Pi's Wi-Fi selector, opened by its top bar icon; never on the server page
export const loadWiFiSelector = onDemandModule(
  () => import('../apps/wifisel.js'), 'the Wi-Fi selector');

// an opening in progress, so a second press while the module loads is not a second open
const openingWindows = { bookmarks: null };

//// what the bar takes from the page ////

// roomConfigs: the rooms by key, in room menu order ({ lr: LIVING_ROOM_CONFIG, … });
// selectRoom(roomKey): draws that room and saves the choice; countActivity(): restarts
// the page's activity timer. The room on screen is App.currentRoom.
let topNavPage = { roomConfigs: {}, selectRoom: null, countActivity: null };

// Hands the bar what it takes from the page, once, before the page is drawn (main.js):
// setTopNavPage({ roomConfigs: ROOM_CONFIGS, selectRoom, countActivity: resetActivityTimer })
export function setTopNavPage({ roomConfigs, selectRoom, countActivity }) {
  topNavPage = {
    roomConfigs: roomConfigs,
    selectRoom: selectRoom,
    countActivity: countActivity
  };
}

// Starts the bar's widgets, once the page is drawn (main.js): on the server page the
// room selector's swipe and the weather, on a Pi's the network icon, which reads the
// Pi's status once now. startTopNav({ isServer: true })
export function startTopNav({ isServer }) {
  if (isServer) {
    App.roomSwipe = new RoomSwipe('room_anchor', {
      neighbourName: (step) => topNavPage.roomConfigs[neighbourRoomKey(step)].name,
      onTurn: turnRoom,
      onRest: restOnRoom
    });
    App.roomSwipe.activate();
    App.weatherWidget = new WeatherWidget();
    App.weatherWidget.activate();
    return;
  }
  App.wifiNavIcon = new WiFiNavIcon('wifi_anchor', 'wifi-menu', {
    openSelector: openWiFiSelector
  });
  App.wifiNavIcon.activate();
}

//// the bar ////

// The top bar, drawn into the page by main.js. f: { isServer }, the server page's bar
// (bookmarks, room selector, the hidden groups' icons, weather) or a Pi's (network icon).
export function topNavTemplate(f) {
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
      ${roomCubeTemplate(Object.values(topNavPage.roomConfigs).map(config => config.name))}
    </a>
  </div>
  <div id="topnav-right">
    ${hiddenGroupIconsTemplate()}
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

// The bar's menus' containers, drawn into the page by main.js; MainMenu fills mainmenu
// with its own rows. wifi-menu is a Pi's network icon's (Ethernet connected.).
export function navDropdownsTemplate() {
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

// the Pi menu's Home row: back to the server's page
function GoToHomePage() {
  window.location = HOME_PAGE_URL;
}

//// the menus' close ////

// closes the menus other modules own, when removeDropdowns() closes the rest
function closePageMenus() {
  if (App.bookmarks) {
    App.bookmarks.close();
  }
  if (App.weatherWidget) {
    App.weatherWidget.closeMenu();
  }
}

// the menus' close also closes the bar's other menus (dropdowns.js)
setPageMenuCloser(closePageMenus);

//// room selector ////

// the room selector: a menu of the other rooms, each row with its room's icon after
// its name, a pick of which switches to that room
function openRoomDropdown() {
  const menuname = 'main-room-dropdown';
  if (!openDropdown(menuname)) {
    return;
  }
  const rows = [];
  for (const [roomKey, config] of Object.entries(topNavPage.roomConfigs)) {
    if (roomKey !== App.currentRoom) {
      rows.push({
        kind: 'item',
        label: config.name,
        endIcon: config.icon,
        onPick: () => pickRoom(roomKey)
      });
    }
  }
  drawMenu(rows, menuname);
}

// a room menu row was picked: draws the room and reads its devices
function pickRoom(roomKey) {
  topNavPage.selectRoom(roomKey);
  // read here, so a swipe's rest still to come need not read it again
  if (App.roomSwipe) {
    App.roomSwipe.cancelRest();
  }
  if (App.roomStateManager) {
    App.roomStateManager.restartStatus();
  }
}

// The room step places from the one on screen in room menu order, wrapping round:
// neighbourRoomKey(1) on the bathroom is 'lr', neighbourRoomKey(-1) on the living room 'bthr'.
function neighbourRoomKey(step) {
  const roomKeys = Object.keys(topNavPage.roomConfigs);
  const roomCount = roomKeys.length;
  const currentPlace = roomKeys.indexOf(App.currentRoom);
  const steppedPlace = currentPlace + step;
  const wrappedRemainder = steppedPlace % roomCount;
  const positivePlace = wrappedRemainder + roomCount;
  const wrappedPlace = positivePlace % roomCount;
  return roomKeys[wrappedPlace];
}

// A turn of the room selector landed: draws the room at once, its devices read only once
// the swiping stops (restOnRoom()). The status refresh is left armed, as stopping it would
// let any click meanwhile start a read (activityBegin() in main.js).
function turnRoom(step) {
  topNavPage.selectRoom(neighbourRoomKey(step));
}

// The swiping stopped on a room: reads its devices, and counts the swipe as activity.
// The read goes first, so the activity timer's own read finds one running.
function restOnRoom() {
  if (App.roomStateManager) {
    App.roomStateManager.restartStatus();
  }
  topNavPage.countActivity();
}

//// bookmarks ////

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

//// Wi-Fi selector ////

// The top bar's Wi-Fi icon: opens the Wi-Fi selector, which hands each status it reads
// to onStatus, the icon's redraw.
async function openWiFiSelector(onStatus) {
  const selectorModule = await loadWiFiSelector();
  if (selectorModule) {
    selectorModule.openWiFiSelector({ onStatus: onStatus });
  }
}
