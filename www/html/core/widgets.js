// Automate - widgets: sliders with an icon on their thumb, colour swatches, the shared
// search box and drag to re-order.

import { makeElement } from './utils.js';

//// swatches and slider icons ////

// the class that draws a swatch larger, as the one set (colorprompt.css)
const SWATCH_ACTIVE_CLASS = 'active-swatch';

// A row's worth of swatches in the colour prompt's style (.color-swatch), one per entry,
// filled with its colour when it has one:
// swatchesTemplate([{ id: 'hvac__swatch-0', title: 'White', color: '#ffffff' }])
export function swatchesTemplate(swatches) {
  let swatchesMarkup = '';
  swatches.forEach(swatch => {
    let colorAttribute = '';
    if (swatch.color) {
      colorAttribute = ` style="background-color: ${swatch.color}"`;
    }
    swatchesMarkup += `
        <div class="color-swatch" id="${swatch.id}" title="${swatch.title}"${colorAttribute}></div>`;
  });
  return swatchesMarkup;
}

// Draws the picked swatch larger and the rest as they are; none picked leaves them all
// the same. markSwatches([['hvac__swatch-0', false], ['hvac__swatch-2', true]])
export function markSwatches(swatchStates) {
  swatchStates.forEach(([swatchId, picked]) => {
    const swatch = document.getElementById(swatchId);
    if (swatch) {
      swatch.classList.toggle(SWATCH_ACTIVE_CLASS, picked === true);
    }
  });
}

// the icon riding on a slider's thumb (dropdowns.css)
const THUMB_ICON_CLASS = 'slider-thumb-icon';

// the part of the slider's range from which its thumb shows the high icon: halfway
const THUMB_ICON_HIGH_FRACTION = 0.5;

// the level at which a thumb with an off icon shows it: 0, not the slider's minimum, as a
// slider starting at 1 is still on there
const THUMB_ICON_OFF_LEVEL = 0;

// the input's own value property, which addThumbIcon() wraps on each slider it is given
const INPUT_VALUE_PROPERTY = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');

// The icons a slider's thumb shows (addThumbIcon()), the low one on the
// bottom half of its range and the high one from halfway up, and the off one, if given, at
// level 0. Every brightness slider (the lamps, the bed, the Pixels, the thermostat's
// backlight) shows the bulbs, struck through at 0. The twinkle icons are the main menu's
// stars slider's, one per zone: the stars through the twinkle zone, struck through at no
// twinkling (icon-slash in dropdowns.css, as the kit has no slashed stars), and a
// meteor through the warp zone, where the stars fly outward. The meteor begins at the
// warp zone's first level, just past the slider's middle, not at the icons' usual
// halfway point, which the twinkle zone's top level still belongs to.
const TWINKLE_HIGH_FRACTION = 129 / 255;

export const SLIDER_ICONS = {
  brightness: { off: 'fad fa-lightbulb-slash', low: 'fad fa-lightbulb', high: 'fad fa-lightbulb-on' },
  speed: { low: 'fad fa-turtle', high: 'fad fa-rabbit-fast' },
  twinkle: {
    off: 'fad fa-stars icon-slash',
    low: 'fad fa-stars',
    high: 'fad fa-meteor',
    highFraction: TWINKLE_HIGH_FRACTION
  }
};

// Puts an icon on a wide slider's thumb, centred on it wherever it is dragged: the low
// icon on the bottom half of the range, the high icon from halfway up (or from the
// fraction `icons.highFraction`, when given, as the stars slider's zones ask), and the
// off icon, if `icons` has one, at level 0. `container` is the slider's
// .slider-wide_container, which the icon is placed in. The icon follows the slider
// while it is dragged and when code sets its value.
// addThumbIcon(row, slider, { off: 'fad fa-lightbulb-slash', low: 'fad fa-lightbulb',
//   high: 'fad fa-lightbulb-on' })
export function addThumbIcon(container, slider, icons) {
  const thumbIcon = makeElement('span', THUMB_ICON_CLASS);
  const iconElement = makeElement('i', icons.low);
  thumbIcon.appendChild(iconElement);
  container.appendChild(thumbIcon);
  const followSlider = () => {
    const sliderMin = Number(slider.min);
    const sliderRange = Number(slider.max) - sliderMin;
    const sliderLevel = Number(slider.value);
    const valueFromMin = sliderLevel - sliderMin;
    let valueFraction = 0;
    if (sliderRange > 0) {
      valueFraction = valueFromMin / sliderRange;
    }
    container.style.setProperty('--thumb-fraction', String(valueFraction));
    let highFraction = THUMB_ICON_HIGH_FRACTION;
    if (icons.highFraction !== undefined) {
      highFraction = icons.highFraction;
    }
    let iconClass = icons.low;
    if (valueFraction >= highFraction) {
      iconClass = icons.high;
    }
    const showsOff = icons.off && sliderLevel === THUMB_ICON_OFF_LEVEL;
    if (showsOff) {
      iconClass = icons.off;
    }
    if (iconElement.className !== iconClass) {
      iconElement.className = iconClass;
    }
  };
  // a value set by code fires no event, so the slider's own value property is wrapped
  Object.defineProperty(slider, 'value', {
    configurable: true,
    get() {
      return INPUT_VALUE_PROPERTY.get.call(slider);
    },
    set(newValue) {
      INPUT_VALUE_PROPERTY.set.call(slider, newValue);
      followSlider();
    }
  });
  slider.addEventListener('input', followSlider);
  followSlider();
}

// A wide slider (.slider-wide) in its track (.slider-wide_container), with `icons` on its
// thumb (addThumbIcon()), built as nodes for a window. `trackClass`, if given, is added to
// the track to size it. Answers { container, slider }; the caller adds its own listeners.
// makeIconSlider({ icons: { low: 'fad fa-turtle', high: 'fad fa-rabbit-fast' },
//   min: 0, max: 255, step: 1, value: 255, trackClass: 'pixels__slider' })
export function makeIconSlider(config) {
  const container = makeElement('div', 'slider-wide_container');
  if (config.trackClass) {
    container.classList.add(config.trackClass);
  }
  const slider = makeElement('input', 'slider-wide');
  slider.type = 'range';
  slider.min = config.min;
  slider.max = config.max;
  slider.step = config.step;
  slider.value = config.value;
  container.appendChild(slider);
  addThumbIcon(container, slider, config.icons);
  return { container, slider };
}

//// shared search box ////

const SEARCH_GLASS_ICON = 'fa-search';

const SEARCH_GLASS_STYLE = 'fad';

const SEARCH_CLEAR_ICON = 'fa-times';

const SEARCH_CLEAR_STYLE = 'fas';

// The icon follows the box's content: a duotone magnifier while empty, else a solid cross
// that clears it.
function setSearchIcon(icon, value) {
  const clear = value !== "";
  icon.classList.toggle(SEARCH_CLEAR_ICON, clear);
  icon.classList.toggle(SEARCH_CLEAR_STYLE, clear);
  icon.classList.toggle(SEARCH_GLASS_ICON, !clear);
  icon.classList.toggle(SEARCH_GLASS_STYLE, !clear);
  icon.classList.toggle('search-row__icon--clear', clear);
}

// what was typed, ready to match against
export function searchTerm(value) {
  return String(value).trim().toLowerCase();
}

// one name against a searchTerm(); an empty term matches everything
export function searchMatches(text, term) {
  if (term === "") {
    return true;
  }
  return String(text).toLowerCase().indexOf(term) !== -1;
}

// Builds the search row (styled in lists.css). options:
//   tag        element to build the row from ('div', or 'a' in a menu)
//   id, boxId  ids for the row and box
//   rowClass   extra class on the row alone
//   partClass  class on the row and both parts (the menu's "nohide")
//   maxLength  longest term the box takes
//   value      what the box opens with
//   onSearch   called with the box's value on every change, clearing included
export function searchRowElement(options) {
  const row = document.createElement(options.tag || 'div');
  if (options.id) {
    row.id = options.id;
  }
  row.className = 'search-row';
  const icon = document.createElement('i');
  icon.className = `${SEARCH_GLASS_STYLE} ${SEARCH_GLASS_ICON} search-row__icon`;
  const box = document.createElement('input');
  box.type = "text";
  box.className = 'text-box search-row__box';
  if (options.boxId) {
    box.id = options.boxId;
  }
  if (options.rowClass) {
    row.className += ` ${options.rowClass}`;
  }
  if (options.partClass) {
    // on the icon too, or clearing a search would close the menu it is in
    row.className += ` ${options.partClass}`;
    icon.className += ` ${options.partClass}`;
    box.className += ` ${options.partClass}`;
  }
  box.placeholder = 'Search here...';
  box.setAttribute("autocorrect", "off");
  box.setAttribute("autocapitalize", "none");
  box.setAttribute("spellcheck", "false");
  if (options.maxLength) {
    box.maxLength = options.maxLength;
  }
  box.value = options.value ? String(options.value) : "";
  const report = () => {
    setSearchIcon(icon, box.value);
    options.onSearch(box.value);
  };
  const clear = () => {
    if (box.value === "") {
      return false; // a magnifier does nothing
    }
    box.value = "";
    report();
    return true;
  };
  // the press must not blur the box, or the keyboard drops away under a clear
  icon.addEventListener('pointerdown', (event) => event.preventDefault());
  icon.addEventListener('click', () => {
    if (clear()) {
      box.focus();
    }
  });
  box.addEventListener('input', report);
  box.addEventListener('keydown', (key_event) => {
    if (key_event.key === 'Escape') {
      key_event.preventDefault();
      clear();
      return;
    }
    if (key_event.key === 'Enter') {
      // rows filter as typed, so this only puts a keyboard away
      key_event.preventDefault();
      box.blur();
    }
  });
  row.appendChild(icon);
  row.appendChild(box);
  setSearchIcon(icon, box.value);
  return row;
}

//// drag to re-order ////

const DRAG_GRIP_CLASS = 'drag-grip';

const DRAG_GRIP_OFF_CLASS = 'drag-grip--off';

// grip handle for a draggable row; a fixed row's grip cannot drag
export function dragGripElement(fixed = false) {
  let className = DRAG_GRIP_CLASS;
  if (fixed === true) {
    className += ` ${DRAG_GRIP_OFF_CLASS}`;
  }
  return makeElement('span', className, '<i class="fad fa-grip-lines"></i>');
}

const DRAG_SCROLL_EDGE = 50;   // px from the scroll box's top or bottom where it starts to scroll

const DRAG_SCROLL_MAX = 1000;  // px per second at that edge's outer end and past it

const DRAG_SCROLL_STEP_MS = 50; // longest frame counted, so a stalled tab does not jump

// the nearest box above an element that scrolls up and down, or the page itself
function verticalScroller(element) {
  let box = element.parentElement;
  while (box && box !== document.body && box !== document.documentElement) {
    const overflowY = getComputedStyle(box).overflowY;
    const scrolls = overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay';
    if (scrolls && box.scrollHeight > box.clientHeight) {
      return box;
    }
    box = box.parentElement;
  }
  return document.scrollingElement || document.documentElement;
}

// Pointer drag re-ordering: the row moves in the DOM while dragged, and the caller
// reads the order back when onDrop fires. Held near the top or bottom of the box the rows
// scroll in, or past it, the box scrolls that way, faster the further out the pointer is,
// as an iOS list does. options: rowClass, onDrop
export class DragSort {

  // no drag until start() takes one
  constructor(options) {
    this.rowClass = options.rowClass;
    this.onDrop = options.onDrop;
    this.drag = null;
    this.scrollFrame = null; // the edge scroll's next frame, while it runs
  }

  // starts a drag from a pointerdown on a grip; true when it did
  start(event) {
    const grip = event.target.closest(`.${DRAG_GRIP_CLASS}`);
    if (!grip || grip.classList.contains(DRAG_GRIP_OFF_CLASS)) {
      return false;
    }
    const row = grip.closest(`.${this.rowClass}`);
    if (!row) {
      return false;
    }
    event.preventDefault();
    const scroller = verticalScroller(row);
    // startY is where the press was in the scrolled content, so scrolling moves the row too
    const contentY = event.clientY + scroller.scrollTop;
    this.drag = {
      row: row,
      grip: grip,
      pointer: event.pointerId,
      scroller: scroller,
      anchor: scroller.style.overflowAnchor, // put back when the drag ends
      clientY: event.clientY, // the pointer's last place on screen
      startY: contentY,
      offset: 0,
      frameTime: null,        // the edge scroll's last frame
      scrollCarry: 0          // the part of a pixel the edge scroll still owes
    };
    // Chrome's scroll anchoring would undo the edge scroll each time the row moves above
    // the rows in view
    scroller.style.overflowAnchor = 'none';
    row.classList.add("drag-row--active");
    grip.setPointerCapture(event.pointerId);
    return true;
  }

  // the next or previous row the dragged row may swap with, or null
  neighbour(row, forward) {
    let next = row.previousElementSibling;
    if (forward === true) {
      next = row.nextElementSibling;
    }
    if (!next || !next.classList.contains(this.rowClass)) {
      return null;
    }
    // rows that cannot be dragged hold their place
    if (next.querySelector(`.${DRAG_GRIP_OFF_CLASS}`)) {
      return null;
    }
    return next;
  }

  // follows the pointer, swapping past a neighbour's mid-point
  move(event) {
    const drag = this.drag;
    if (!drag || event.pointerId !== drag.pointer) {
      return;
    }
    event.preventDefault();
    drag.clientY = event.clientY;
    this.follow();
    this.startEdgeScroll();
  }

  // Places the dragged row under the pointer's spot in the content, swapping it past each
  // neighbour whose mid-point it crosses. At the last place it can take it stops, so it never
  // hangs past the rows and the edge scroll ends with them.
  follow() {
    const drag = this.drag;
    const contentY = drag.clientY + drag.scroller.scrollTop;
    drag.offset = contentY - drag.startY;
    let stepped = true;
    while (stepped) {
      const forward = drag.offset > 0;
      const other = this.neighbour(drag.row, forward);
      const reach = other ? other.offsetHeight : 0;
      stepped = other !== null && reach > 0 && Math.abs(drag.offset) > (reach / 2);
      if (stepped) {
        if (forward) {
          drag.row.parentNode.insertBefore(other, drag.row);
          drag.startY += reach;
          drag.offset -= reach;
        } else {
          drag.row.parentNode.insertBefore(drag.row, other);
          drag.startY -= reach;
          drag.offset += reach;
        }
      } else if (other === null) {
        drag.offset = 0;
      }
    }
    drag.row.style.transform = `translateY(${drag.offset}px)`;
  }

  // The edge scroll's speed in px per second for where the pointer is: 0 away from the edges,
  // rising to DRAG_SCROLL_MAX across the DRAG_SCROLL_EDGE band, negative for up. 0 too when
  // the box cannot go further that way.
  edgeSpeed() {
    const drag = this.drag;
    const scroller = drag.scroller;
    // the part of the box on screen
    let boxTop = 0;
    let boxBottom = window.innerHeight;
    if (scroller !== document.scrollingElement && scroller !== document.documentElement) {
      const rect = scroller.getBoundingClientRect();
      boxTop = Math.max(rect.top, 0);
      boxBottom = Math.min(rect.bottom, window.innerHeight);
    }
    const scrollMax = scroller.scrollHeight - scroller.clientHeight;
    const intoBottom = drag.clientY - (boxBottom - DRAG_SCROLL_EDGE);
    const intoTop = (boxTop + DRAG_SCROLL_EDGE) - drag.clientY;
    if (intoBottom > 0 && scroller.scrollTop < scrollMax) {
      const share = Math.min(intoBottom / DRAG_SCROLL_EDGE, 1);
      return share * DRAG_SCROLL_MAX;
    }
    if (intoTop > 0 && scroller.scrollTop > 0) {
      const share = Math.min(intoTop / DRAG_SCROLL_EDGE, 1);
      return -1 * share * DRAG_SCROLL_MAX;
    }
    return 0;
  }

  // runs the edge scroll while the pointer is at an edge, as the pointer can rest there
  startEdgeScroll() {
    if (this.scrollFrame !== null || this.edgeSpeed() === 0) {
      return;
    }
    this.drag.frameTime = null;
    this.drag.scrollCarry = 0;
    this.scrollFrame = requestAnimationFrame((time) => this.edgeScrollStep(time));
  }

  // One frame of the edge scroll: scrolls by the speed times the frame's length, moves the row
  // with it, and asks for the next frame until the pointer leaves the edge or the box ends.
  edgeScrollStep(time) {
    this.scrollFrame = null;
    const drag = this.drag;
    if (!drag) {
      return;
    }
    const speed = this.edgeSpeed();
    if (speed === 0) {
      return;
    }
    // the first frame only takes the time
    if (drag.frameTime !== null) {
      const frameMs = Math.min(time - drag.frameTime, DRAG_SCROLL_STEP_MS);
      // scrollTop keeps whole pixels on some browsers, so the rest waits for the next frame
      const wanted = (speed * frameMs / 1000) + drag.scrollCarry;
      const wholePixels = Math.trunc(wanted);
      drag.scrollCarry = wanted - wholePixels;
      drag.scroller.scrollTop += wholePixels;
      this.follow();
    }
    drag.frameTime = time;
    this.scrollFrame = requestAnimationFrame((nextTime) => this.edgeScrollStep(nextTime));
  }

  // ends the drag and reports the drop
  end(event) {
    const drag = this.drag;
    if (!drag || (event && event.pointerId !== drag.pointer)) {
      return;
    }
    this.cancel();
    this.onDrop();
  }

  // drops the drag without reporting it
  cancel() {
    const drag = this.drag;
    if (!drag) {
      return;
    }
    if (this.scrollFrame !== null) {
      cancelAnimationFrame(this.scrollFrame);
      this.scrollFrame = null;
    }
    drag.scroller.style.overflowAnchor = drag.anchor;
    drag.row.style.transform = "";
    drag.row.classList.remove("drag-row--active");
    if (drag.grip.hasPointerCapture(drag.pointer)) {
      drag.grip.releasePointerCapture(drag.pointer);
    }
    this.drag = null;
  }

  // is a row being dragged
  isDragging() {
    return this.drag !== null;
  }
}
