// Automate - Pixels window (server page only): one box per LED host the API lists,
// with its name, status line, page link, and its brightness and speed sliders. Every
// host is asked at once, so one that is off shows "Not available" without holding up the
// rest. State is on App.pixelsWindow while open.

import { sendCmd, promptWindow, onButtons,
  makeElement, requestThrottle, gridButtonTemplate, closeButtonTemplate, showSpinner,
  windowTitleTemplate, makeIconSlider, SETTINGS_WINDOW_CLASS } from './utils.js';
import { removeDropdowns, spinnerIds, SLIDER_MS, PIXELS_SLIDERS,
  PIXELS_SPEED_REAL } from './dropdowns.js';
import { LED_EFFECTS } from './opts.js';

// The LED hosts, from the API's opts.json, the list every LED command goes to:
//   fc_host_list -> [{ url: 'http://192.168.1.12:80', name: 'LEDwall' }]
const PIXELS_LIST_CMD = 'fc_host_list';
// effect -> its name in the Animated menu: 'maze' => 'Maze'
const PIXELS_EFFECT_NAMES = new Map(LED_EFFECTS);

// One host's commands (nodeapi/ledparser.js), with its name as the second argument:
//   fc_host_status -> { effect: "maze", state: "active", color: null, brightness: 128,
//                       speed: 128 }
//   fc_host_set_120 -> "OK" (the brightness), fc_host_speed_set_64 -> "OK" (the speed)
// Anything else means the host did not answer. speed is null from a Pi deployed before it.
const PIXELS_STATUS_CMD = 'fc_host_status';
const PIXELS_SET_OK = 'OK';

const PIXELS_PROMPT_ID = 'pixels__prompt';
// the window's title, with the Pixels group's icon
const PIXELS_TITLE = 'Pixels';
const PIXELS_TITLE_ICON = 'fad fa-stars';
const PIXELS_LOADING = 'Loading...';
const PIXELS_NO_LIST = 'Could not read the host list';
const PIXELS_NO_HOSTS = 'No LED hosts listed';
const PIXELS_UNAVAILABLE = 'Not available';

// A status line for each state: after an effect's name, or after a colour dot.
const PIXELS_STATE_TEXT = {
  active: 'is active',
  paused: 'is paused',
  color: 'is set'
};
// the state line for 'off', and for anything else
const PIXELS_NOT_ACTIVE = 'Not active';
// an effect missing from the effects file
const PIXELS_EFFECT_FALLBACK = 'Effect';
const PIXELS_LINK_ICON = 'fad fa-external-link-alt';
// the window's two buttons (widened in pixels.css)
const PIXELS_BUTTON_CLASS = 'button_left_txtwin';

// a host's box while its status is read, and once it did not answer
const PIXELS_LOADING_CLASS = 'is-loading';
const PIXELS_DOWN_CLASS = 'is-down';
const PIXELS_MESSAGE_ERROR_CLASS = 'pixels__message--error';
// the Refresh button's label and the spinner standing in for its icon while the hosts
// are asked
const PIXELS_REFRESH = spinnerIds('pixels__refresh');
// how long a slider takes to move to a level read on Refresh
const PIXELS_SLIDE_MS = 300;

// the brightness and the speed every host counts in
const PIXELS_LEVEL_MIN = 0;
const PIXELS_LEVEL_MAX = 255;
const PIXELS_LEVEL_STEP = 1;

// Each host's sliders, in box order: the status field it shows, the command that sets it
// (<setCommand>_<level>), and where it rests while the host gives no level. Labels and
// icons are the Control menu's (PIXELS_SLIDERS in dropdowns.js).
const PIXELS_LEVELS = [
  {
    key: 'brightness',
    setCommand: 'fc_host_set',
    noLevel: PIXELS_LEVEL_MIN,
    slider: PIXELS_SLIDERS.brightness
  },
  {
    key: 'speed',
    setCommand: 'fc_host_speed_set',
    noLevel: PIXELS_SPEED_REAL,
    slider: PIXELS_SLIDERS.speed
  }
];

// Opens the window and asks every host for its status.
export function openPixelsWindow() {
  if (App.pixelsWindow) {
    return;
  }
  removeDropdowns();
  const promptElement = promptWindow(PIXELS_PROMPT_ID, `
    ${windowTitleTemplate({ icon: PIXELS_TITLE_ICON, text: PIXELS_TITLE })}
    <div class="pixels__hosts scroll-bar-style" id="pixels__hosts"></div>
    <div class="popup-actions settings-actions pixels__actions">
      ${closeButtonTemplate({
        buttonId: 'pixels__btn-close',
        onClose: () => closePixelsWindow(),
        buttonClass: PIXELS_BUTTON_CLASS
      })}
      ${gridButtonTemplate({
        buttonId: 'pixels__btn-refresh',
        icon: 'fad fa-sync-alt',
        ...PIXELS_REFRESH,
        iconSpinner: true,
        buttonClass: PIXELS_BUTTON_CLASS
      })}
    </div>
  `, SETTINGS_WINDOW_CLASS);
  const pixelsWindow = {
    win: promptElement,
    hostList: document.getElementById('pixels__hosts'),
    refreshText: document.getElementById(PIXELS_REFRESH.textId),
    refreshSpinner: document.getElementById(PIXELS_REFRESH.spinnerId),
    // per host, in file order: its name, box, state line and slider
    hosts: [],
    // bumped per load, so an older host list cannot draw over a newer one
    loadSeq: 0,
    // one throttle serves every slider, as only one can be dragged at a time
    sendLevel: requestThrottle((hostName, setCommand, level) => {
      sendCmd('leds', `${setCommand}_${level}`, hostName);
    }, SLIDER_MS),
    // set on close; a late reply is dropped
    closed: false
  };
  App.pixelsWindow = pixelsWindow;
  onButtons(promptElement, (button) => {
    switch (button.id) {
      case 'pixels__btn-refresh':
        pixelsLoadHosts(pixelsWindow);
        break;
    }
  });
  pixelsLoadHosts(pixelsWindow);
}

// Takes the window down, with any level waiting to go and slider still moving.
export function closePixelsWindow() {
  const pixelsWindow = App.pixelsWindow;
  if (!pixelsWindow) {
    return;
  }
  App.pixelsWindow = null;
  pixelsWindow.closed = true;
  pixelsClearHosts(pixelsWindow);
  pixelsWindow.win.remove();
}

// the Refresh button's spinner in its icon's place while the hosts are asked, or the icon
function pixelsShowRefreshing(pixelsWindow, refreshing) {
  showSpinner(pixelsWindow.refreshText, pixelsWindow.refreshSpinner, refreshing);
}

// Reads the host list, draws a box per host, then asks every host at once;
// each box fills in as its answer lands, with the Refresh spinner turning until the last.
// While the list is unchanged the boxes stay, sliders moving to the new level.
async function pixelsLoadHosts(pixelsWindow) {
  pixelsWindow.loadSeq += 1;
  const sequence = pixelsWindow.loadSeq;
  if (pixelsWindow.hosts.length === 0) {
    pixelsShowMessage(pixelsWindow, PIXELS_LOADING, false);
  }
  pixelsShowRefreshing(pixelsWindow, true);
  const hostList = await sendCmd('leds', PIXELS_LIST_CMD);
  if (pixelsWindow.closed === true || sequence !== pixelsWindow.loadSeq) {
    return;
  }
  let hosts = [];
  let listError = '';
  if (!Array.isArray(hostList)) {
    listError = PIXELS_NO_LIST;
  } else {
    hosts = hostList;
    if (hosts.length === 0) {
      listError = PIXELS_NO_HOSTS;
    }
  }
  if (listError !== '') {
    pixelsClearHosts(pixelsWindow);
    pixelsShowMessage(pixelsWindow, listError, true);
    pixelsShowRefreshing(pixelsWindow, false);
    return;
  }
  if (!pixelsSameHosts(pixelsWindow.hosts, hosts)) {
    pixelsClearHosts(pixelsWindow);
    pixelsWindow.hostList.textContent = '';
    hosts.forEach((host, hostIndex) => {
      const hostControls = pixelsHostBox(pixelsWindow, host, hostIndex);
      pixelsWindow.hosts.push(hostControls);
      pixelsWindow.hostList.appendChild(hostControls.box);
    });
  }
  const statusReads = pixelsWindow.hosts.map(hostControls => {
    return pixelsReadStatus(pixelsWindow, hostControls);
  });
  await Promise.all(statusReads);
  // a newer Refresh owns the spinner from here
  if (pixelsWindow.closed === true || sequence !== pixelsWindow.loadSeq) {
    return;
  }
  pixelsShowRefreshing(pixelsWindow, false);
}

// are these the hosts the boxes on screen were drawn for, in order?
function pixelsSameHosts(hostControlsList, hosts) {
  if (hostControlsList.length !== hosts.length) {
    return false;
  }
  return hosts.every((host, hostIndex) => {
    const hostControls = hostControlsList[hostIndex];
    return hostControls.name === host.name && hostControls.url === host.url;
  });
}

// Lets go of the boxes about to leave the screen: a waiting level, a moving slider.
function pixelsClearHosts(pixelsWindow) {
  pixelsWindow.sendLevel.cancel();
  pixelsWindow.hosts.forEach(hostControls => {
    hostControls.levels.forEach(levelControls => pixelsStopSlide(levelControls));
  });
  pixelsWindow.hosts = [];
}

// one line of text in place of the boxes: Loading..., or what went wrong
function pixelsShowMessage(pixelsWindow, text, isError) {
  const message = makeElement('div', 'pixels__message');
  message.classList.toggle(PIXELS_MESSAGE_ERROR_CLASS, isError === true);
  message.textContent = text;
  pixelsWindow.hostList.textContent = '';
  pixelsWindow.hostList.appendChild(message);
}

// One host's box: name over state line and page link, above a labelled slider per level
// (brightness, speed), greyed until its status is read. Built node by node, as names and
// URLs are file text.
// Answers { name, url, box, stateLine, stateKey, levels, readSeq }, levels holding
// pixelsLevelControls()'s answer for each of PIXELS_LEVELS, in order.
function pixelsHostBox(pixelsWindow, host, hostIndex) {
  const box = makeElement('div', 'settings-box pixels__host');
  box.id = `pixels__host-${hostIndex}`;
  box.classList.add(PIXELS_LOADING_CLASS);
  const head = makeElement('div', 'settings-box__head pixels__host-head');
  const nameColumn = makeElement('div', 'pixels__name');
  const label = makeElement('span', 'pixels__label');
  label.textContent = host.name;
  const stateLine = makeElement('span', 'pixels__state');
  stateLine.textContent = PIXELS_LOADING;
  nameColumn.append(label, stateLine);
  const link = makeElement('a', 'pixels__link');
  link.href = host.url;
  link.title = host.name;
  link.appendChild(makeElement('i', PIXELS_LINK_ICON));
  // shown in the link's place once the host has not answered
  const status = makeElement('span', 'pixels__status');
  status.textContent = PIXELS_UNAVAILABLE;
  head.append(nameColumn, link, status);
  box.appendChild(head);
  const hostControls = {
    name: host.name,
    url: host.url,
    box: box,
    stateLine: stateLine,
    // what the state line shows, so an unchanged status is not redrawn
    stateKey: '',
    levels: [],
    // bumped per status read: only the newest answer shows
    readSeq: 0
  };
  PIXELS_LEVELS.forEach(level => {
    const levelControls = pixelsLevelControls(pixelsWindow, hostControls, level);
    hostControls.levels.push(levelControls);
    box.appendChild(levelControls.item);
  });
  return hostControls;
}

// One level's part of a host's box: its label over its slider between the slider's two
// icons, the slider sending while dragged and once more on release.
// Answers { level, item, slider, slideFrame, dragging, saveSeq }.
function pixelsLevelControls(pixelsWindow, hostControls, level) {
  const item = makeElement('div', 'pixels__level');
  const levelHead = makeElement('div', 'settings-box__head pixels__level-head');
  const levelLabel = makeElement('span', 'pixels__level-label');
  levelLabel.textContent = level.slider.label;
  levelHead.appendChild(levelLabel);
  const iconSlider = makeIconSlider({
    low: level.slider.low,
    high: level.slider.high,
    min: PIXELS_LEVEL_MIN,
    max: PIXELS_LEVEL_MAX,
    step: PIXELS_LEVEL_STEP,
    value: level.noLevel,
    rest: level.slider.rest,
    snap: level.slider.snap,
    trackClass: 'pixels__slider'
  });
  const slider = iconSlider.slider;
  slider.disabled = true;
  item.append(levelHead, iconSlider.container);
  const levelControls = {
    level: level,
    item: item,
    slider: slider,
    // the animation frame of a moving slider, or null
    slideFrame: null,
    // while held, a level read leaves the slider be
    dragging: false,
    // bumped per release: only the newest answer marks the host
    saveSeq: 0
  };
  // a slider taken hold of stops moving
  slider.addEventListener('pointerdown', () => {
    levelControls.dragging = true;
    pixelsStopSlide(levelControls);
  });
  slider.addEventListener('pointerup', () => {
    levelControls.dragging = false;
  });
  slider.addEventListener('pointercancel', () => {
    levelControls.dragging = false;
  });
  // sends while dragged, and once more on release
  slider.addEventListener('input', () => {
    pixelsWindow.sendLevel(hostControls.name, level.setCommand, slider.value);
  });
  slider.addEventListener('change', () => {
    levelControls.dragging = false;
    pixelsWindow.sendLevel.cancel();
    pixelsSaveLevel(pixelsWindow, hostControls, levelControls, slider.value);
  });
  return levelControls;
}

// Shows a host from its status, its sliders moving to its brightness and speed (or put
// straight there when just shown); a null status shows it as not available. A level the
// host gives none of (the speed, from a Pi deployed before it) rests disabled.
function pixelsShowHost(pixelsWindow, hostControls, status) {
  const isDown = status === null;
  const wasLoading = hostControls.box.classList.contains(PIXELS_LOADING_CLASS);
  const wasDown = hostControls.box.classList.contains(PIXELS_DOWN_CLASS);
  const sliderWasShowing = !wasLoading && !wasDown;
  hostControls.box.classList.remove(PIXELS_LOADING_CLASS);
  hostControls.box.classList.toggle(PIXELS_DOWN_CLASS, isDown);
  if (isDown) {
    hostControls.levels.forEach(levelControls => {
      levelControls.slider.disabled = true;
      pixelsStopSlide(levelControls);
    });
    // so the line is drawn again when the host comes back
    hostControls.stateKey = '';
    return;
  }
  hostControls.levels.forEach(levelControls => {
    const hostLevel = status[levelControls.level.key];
    const hasLevel = Number.isInteger(hostLevel);
    let shownLevel = levelControls.level.noLevel;
    if (hasLevel) {
      shownLevel = hostLevel;
    }
    levelControls.slider.disabled = !hasLevel;
    if (sliderWasShowing) {
      pixelsSlideTo(levelControls, shownLevel);
    } else {
      pixelsStopSlide(levelControls);
      levelControls.slider.value = shownLevel;
    }
  });
  pixelsShowState(pixelsWindow, hostControls, status);
}

// Moves a slider to `level` over PIXELS_SLIDE_MS, easing out; one being held stays. Setting
// the value sends nothing, as only the slider's own events do.
function pixelsSlideTo(levelControls, level) {
  pixelsStopSlide(levelControls);
  if (levelControls.dragging === true) {
    return;
  }
  const slider = levelControls.slider;
  const startLevel = Number(slider.value);
  const levelChange = level - startLevel;
  if (levelChange === 0) {
    return;
  }
  const startTime = performance.now();
  const step = (frameTime) => {
    const elapsedMs = frameTime - startTime;
    let progress = elapsedMs / PIXELS_SLIDE_MS;
    if (progress > 1) {
      progress = 1;
    }
    // ease-out cubic
    const progressLeft = 1 - progress;
    const easedLeft = progressLeft * progressLeft * progressLeft;
    const easedProgress = 1 - easedLeft;
    const levelMoved = levelChange * easedProgress;
    slider.value = Math.round(startLevel + levelMoved);
    if (progress < 1) {
      levelControls.slideFrame = requestAnimationFrame(step);
    } else {
      levelControls.slideFrame = null;
    }
  };
  levelControls.slideFrame = requestAnimationFrame(step);
}

// stops a moving slider where it has got to
function pixelsStopSlide(levelControls) {
  if (levelControls.slideFrame === null) {
    return;
  }
  cancelAnimationFrame(levelControls.slideFrame);
  levelControls.slideFrame = null;
}

// Writes a host's state line when it says something new:
//   { state: 'active', effect: 'maze' } -> "Maze is active"
//   { state: 'color', color: 'FF8800' } -> an orange dot, then "is set"
//   { state: 'off' }                    -> "Not active"
function pixelsShowState(pixelsWindow, hostControls, status) {
  const stateLine = hostControls.stateLine;
  let lineText = PIXELS_NOT_ACTIVE;
  let dotColor = null;
  if (status.state === 'color') {
    lineText = PIXELS_STATE_TEXT.color;
    dotColor = status.color;
  } else if (status.state === 'active' || status.state === 'paused') {
    let effectName = PIXELS_EFFECT_FALLBACK;
    if (status.effect !== null) {
      effectName = PIXELS_EFFECT_NAMES.get(status.effect) || status.effect;
    }
    lineText = `${effectName} ${PIXELS_STATE_TEXT[status.state]}`;
  }
  const stateKey = `${status.state}|${dotColor}|${lineText}`;
  if (stateKey === hostControls.stateKey) {
    return;
  }
  hostControls.stateKey = stateKey;
  stateLine.textContent = '';
  if (status.state === 'color') {
    const colorDot = makeElement('span', 'pixels__color');
    if (dotColor !== null) {
      colorDot.style.backgroundColor = `#${dotColor}`;
    }
    stateLine.append(colorDot, lineText);
  } else {
    stateLine.textContent = lineText;
  }
}

// Asks one host for its status: a status object, or anything else for a host that is down.
async function pixelsReadStatus(pixelsWindow, hostControls) {
  hostControls.readSeq += 1;
  const sequence = hostControls.readSeq;
  const reply = await sendCmd('leds', PIXELS_STATUS_CMD, hostControls.name);
  // closed, or a later Refresh has asked again
  if (pixelsWindow.closed === true || sequence !== hostControls.readSeq) {
    return;
  }
  const isStatus = reply !== null && typeof reply === 'object';
  if (!isStatus || !Number.isInteger(reply.brightness)) {
    pixelsShowHost(pixelsWindow, hostControls, null);
    return;
  }
  pixelsShowHost(pixelsWindow, hostControls, reply);
}

// Sends the level a slider was let go at; a host that does not take it is marked not
// available, unless a newer release of that slider is on its way.
async function pixelsSaveLevel(pixelsWindow, hostControls, levelControls, level) {
  levelControls.saveSeq += 1;
  const sequence = levelControls.saveSeq;
  const setCommand = levelControls.level.setCommand;
  const reply = await sendCmd('leds', `${setCommand}_${level}`, hostControls.name);
  if (pixelsWindow.closed === true || sequence !== levelControls.saveSeq) {
    return;
  }
  if (reply !== PIXELS_SET_OK) {
    pixelsShowHost(pixelsWindow, hostControls, null);
  }
}
