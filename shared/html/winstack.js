// Automate: the window stack. Every window and floating menu on the page is given its
// z-index here, in the order it was shown: the newest one shown is on top, so a window
// opened from another (the colour prompt from the bed window, the bookmark edit window
// from the bookmarks menu) always covers it, and none is ever left underneath. While
// any window is shown, <body> has the window-active class, which dims the main grid
// (groups.css). The message and volume popups (.popup-alert) are not in the stack:
// they stand above it at --popup-z (main.css).
//
// Nothing has to tell the stack a window opened: it watches the page and notices a
// window added, removed, shown or hidden by its own style or class (display, a class,
// the hidden attribute). A new window takes part by having one of the classes in
// WINDOW_SELECTOR (a promptWindow() is a .prompt_win). Imports nothing; used by
// main.js alone, which calls installWindowStack() once the page is drawn.

// what is a window: the prompt windows, the camera window and the colour prompt
const WINDOW_SELECTOR = '.prompt_win, .popup-win, #color-popup';
// a dropdown menu outside a window floats over the page as a window does, but dims
// nothing; a menu inside a window is layered by that window's own rules
const MENU_SELECTOR = '.dd-content';
const STACK_SELECTOR = `${WINDOW_SELECTOR}, ${MENU_SELECTOR}`;
// on <body> while a window is shown
const WINDOW_ACTIVE_CLASS = 'window-active';
// the lowest z-index the stack gives, from :root in main.css
const BASE_Z_PROPERTY = '--stack-base-z';
const DEFAULT_BASE_Z = 1000;
// the attributes that show or hide an element
const WATCHED_ATTRIBUTES = ['style', 'class', 'hidden'];

// the shown windows and menus, bottom first
let stackOrder = [];
let stackObserver = null;
let baseZ = DEFAULT_BASE_Z;

// Is this element layered by the stack: a window or a menu, and not inside a window,
// whose own stacking context layers what it holds.
function isStackMember(element) {
  const parent = element.parentElement;
  if (parent && parent.closest(WINDOW_SELECTOR)) {
    return false;
  }
  return true;
}

// is the element on screen: in the page and drawn (no display: none on it or above it)
function isShown(element) {
  if (!element.isConnected) {
    return false;
  }
  const boxCount = element.getClientRects().length;
  return boxCount > 0;
}

// is this stack member a window rather than a menu
function isWindow(element) {
  return element.matches(WINDOW_SELECTOR);
}

// The stack members shown now, in page order.
function shownMembers() {
  const shown = [];
  const candidates = document.querySelectorAll(STACK_SELECTOR);
  candidates.forEach(element => {
    if (isStackMember(element) && isShown(element)) {
      shown.push(element);
    }
  });
  return shown;
}

// sets an element's z-index only when it changes, so an unchanged stack writes nothing
function setStackZ(element, zIndex) {
  const zText = String(zIndex);
  if (element.style.zIndex !== zText) {
    element.style.zIndex = zText;
  }
}

// Brings the stack up to date: those still shown keep their order, those shown since
// go on top (in page order when several came at once), those gone hand back their
// own z-index, and each member is numbered up from the base:
// [optionsWindow, outputWindow] -> z-index 1000, 1001
function refreshStack() {
  const shown = shownMembers();
  const stillShown = stackOrder.filter(element => shown.includes(element));
  const newlyShown = shown.filter(element => !stackOrder.includes(element));
  const gone = stackOrder.filter(element => !shown.includes(element));
  gone.forEach(element => {
    element.style.zIndex = '';
  });
  stackOrder = stillShown.concat(newlyShown);
  stackOrder.forEach((element, stackIndex) => {
    const zIndex = baseZ + stackIndex;
    setStackZ(element, zIndex);
  });
  const windowShown = stackOrder.some(isWindow);
  document.body.classList.toggle(WINDOW_ACTIVE_CLASS, windowShown);
}

// does an added or removed node hold a stack member (or is one)
function nodesHoldMember(nodeList) {
  for (const node of nodeList) {
    if (node.nodeType !== Node.ELEMENT_NODE) {
      continue;
    }
    if (node.matches(STACK_SELECTOR) || node.querySelector(STACK_SELECTOR)) {
      return true;
    }
  }
  return false;
}

// Could this change have shown or hidden a stack member. Most changes on the page
// (a slider dragged, a row redrawn, a spinner) touch none, and cost only this test.
function recordTouchesStack(record) {
  if (record.type === 'attributes') {
    return record.target.matches(STACK_SELECTOR);
  }
  const added = nodesHoldMember(record.addedNodes);
  const removed = nodesHoldMember(record.removedNodes);
  return added || removed;
}

// The observer's callback: runs once per batch of changes, before the page is painted,
// so a window is never drawn without its place in the stack.
function onPageChanged(records) {
  const touched = records.some(recordTouchesStack);
  if (!touched) {
    return;
  }
  refreshStack();
  // drop the records of the stack's own z-index and class writes
  stackObserver.takeRecords();
}

// reads the stack's base z-index from :root, so main.css holds the layer numbers
function readBaseZ() {
  const rootStyle = getComputedStyle(document.documentElement);
  const baseText = rootStyle.getPropertyValue(BASE_Z_PROPERTY).trim();
  const parsedBase = parseInt(baseText, 10);
  if (Number.isFinite(parsedBase)) {
    return parsedBase;
  }
  return DEFAULT_BASE_Z;
}

// Starts the stack: called once from main.js after the page's markup is in place.
export function installWindowStack() {
  if (stackObserver) {
    return;
  }
  baseZ = readBaseZ();
  stackObserver = new MutationObserver(onPageChanged);
  stackObserver.observe(document.body, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: WATCHED_ATTRIBUTES
  });
  refreshStack();
}
