// Automate - the APT group, on the server page alone: the scene buttons (Lights, Room,
// All Rooms), the YouTube and Media links, the HVAC button with its icons, and the
// buttons that open the thermostat window, the doorway camera, the Server options window
// and the lists window. main.js draws the group and the camera window into the page and
// hands the group the page's rooms (setAptRooms()).
// by Ben Provenzano III

import { setDisplayById, GoToExtPage, onDemandModule } from '../core/utils.js';
import { sendCmd, singleFlight } from '../core/api.js';
import { registerListeners, gridButtonTemplate, closeButtonTemplate,
  dropdownButtonTemplate } from '../core/buttons.js';
import { removeDropdowns, openDropdown } from '../core/dropdowns.js';
import { EXT_PAGES } from '../core/opts.js';
import { openServerOptions, closeServerWindows } from './server.js';

// The windows the group's buttons open, loaded by their first use. main.js loads them
// ahead once the page is idle (SERVER_PRELOADS), and asks loadHvac whether the thermostat
// window is loaded, to pause and resume its reads and to close it.
export const loadHvac = onDemandModule(() => import('./hvac.js'), 'the temperature window');
export const loadLists = onDemandModule(() => import('./lists.js'), 'the lists window');
export const loadCamera = onDemandModule(() => import('./camera.js'), 'the camera window');

// an opening in progress, so a second press while the module loads is not a second open
const openingWindows = { lists: null };
// bumped by closePopup(), so a camera still loading does not open over what came after
let cameraOpenCount = 0;

//// the page's rooms ////

// The rooms as the page has them: configs, every room's config in room menu order, and
// currentRoute, a function that answers the API route of the room on screen ('livingrm').
let aptRooms = { configs: [], currentRoute: null };

// Hands the group the page's rooms, once, before the page is drawn (main.js):
// setAptRooms({ configs: [LIVING_ROOM_CONFIG, …], currentRoute: currentRoomRoute })
export function setAptRooms({ configs, currentRoute }) {
  aptRooms = { configs: configs, currentRoute: currentRoute };
}

//// scenes ////

// The scenes' route: every room's (/api/scenes/all-on, all-off), and below a room's
// route its own (/api/<room>/scenes/on, off, lights-on, lights-off)
const SCENES_ROUTE = 'scenes';

// Starts a scene of the room on screen: sendRoomScene('lights-off')
function sendRoomScene(scene) {
  sendCmd(`${aptRooms.currentRoute()}/${SCENES_ROUTE}`, scene);
}

//// the group ////

// the On and Off rows of the three APT menus
function onOffRowsTemplate(onRowId, offRowId) {
  return `
    <a id="${onRowId}"> On<i class="fad fa-toggle-on"></i></a>
    <a id="${offRowId}"> Off<i class="fad fa-toggle-off"></i></a>`;
}

// The server-only APT group, drawn into the main grid by main.js. The Room button shows
// the room on screen's icon, which main.js sets as it draws a room (selectRoom()); it is
// drawn with the first room's until then.
// The scene buttons (Lights, Room, All Rooms) show no status icon, yet a scene changes
// the room's devices, so each is drawn with statusRefresh: a pick in its menu has the
// room's status read again soon.
export function aptGroupTemplate() {
  const firstRoomConfig = aptRooms.configs[0];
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

// A room status's HVAC field (null when the read failed) onto the HVAC button; main.js
// hands it to the room's status, which calls it with every read.
export function onRoomStatusHvac(hvac) {
  showHvacState(hvacButtonState(hvac));
}

// the temperature / humidity button
async function openTemperatureWindow() {
  const hvacModule = await loadHvac();
  if (hvacModule) {
    hvacModule.openHvacWindow(climateRoomConfigs());
  }
}

// The rooms the temperature window can read, in room menu order: those whose config
// has a climate. -> [LIVING_ROOM_CONFIG, BEDROOM_CONFIG]
function climateRoomConfigs() {
  const allRooms = aptRooms.configs;
  return allRooms.filter(roomConfig => roomConfig.climate);
}

//// doorway camera ////

// the camera window, which main.js draws into the page from the start; CameraView fills
// and shows it
export function cameraPopupTemplate() {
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

//// Server window ////

// Server button: the options window, over nothing else
function openServerWindow() {
  closePopup();
  openServerOptions();
}

//// lists window ////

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
