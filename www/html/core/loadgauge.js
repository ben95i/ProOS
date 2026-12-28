// Automate - the server windows' loading gauge (VMs, UPS, Disks and Status windows, and
// the Server window's Archive attach and detach, which it follows step by step with no
// parts to give way to): until a window's first read lands, the gauge stands alone between the window's border
// and its buttons, its title and its parts hidden, the window the VMs window's size
// (styles/loadgauge.css). A word with its icon over the site's progress bar (main.css
// .progress_grid) and a line under it, in a grey-edged box. While the read waits the bar
// fills ever slower towards WAIT_PERCENT, saying the host is slow after a while; once it
// lands the bar fills, shows DONE_MS, and the title and parts take the gauge's place.
// A read with no answer leaves the gauge up in a final state (No answer) until the
// window reads again.
//
// const gauge = new LoadGauge({ win, gaugeId: 'ups__gauge', parts: [body],
//   states: UPS_LOAD_STATES, expectedMs: 1500, slowMs: 5000 });
// markup: loadGaugeTemplate('ups__gauge'), anywhere in the window above its buttons
// gauge.start()                   a first read begins: the bar from empty, 'asking'
// gauge.show('offline')           it failed: a final state at a full bar
// gauge.finish('drawing', { count: 6 }, () => ...)   it landed: the parts in its place
// gauge.step('unlocking', 50, { detail: '...' })      a step of a job it follows (the
//                                 Server window's Archive): the bar at a percent
// gauge.destroy()                 the window closed
//
// The states, by name, each { icon, word, line, tone }: 'asking' and 'slow' are drawn
// while a read waits, the rest are the window's to show; a line's <name> is filled from
// the fill given with the state, and tone 'failed' or 'warn' turns the bar red or
// yellow. Imports nothing.

//// settings ////

// the bar's most while a read waits, and how often it moves
const WAIT_PERCENT = 90;
const TICK_MS = 200;
// how long the full bar shows before the window's parts take its place
const DONE_MS = 400;
// the window's size while the gauge shows, set on it inline as it may have its own by
// its id (the Disks window's height): loadgauge.css's variables
const LOADING_WINDOW_SIZE = {
  width: 'var(--load-gauge-window-width)',
  minWidth: '0',
  height: 'auto'
};

//// markup ////

// The gauge's markup, its outer element's id given: loadGaugeTemplate('vms__gauge')
export function loadGaugeTemplate(gaugeId) {
  return `
    <div class="load-gauge" id="${gaugeId}">
      <div class="load-gauge__head">
        <i class="load-gauge__icon"></i>
        <span class="load-gauge__word"></span>
      </div>
      <div class="progress_grid"><div class="bar_progress load-gauge__bar"></div></div>
      <div class="load-gauge__line"></div>
    </div>`;
}

//// gauge ////

export class LoadGauge {
  // config: win (the window element), gaugeId (loadGaugeTemplate's), parts (the elements
  // the gauge stands in place of), states (above), expectedMs (a usual read, which fills
  // two thirds of the waiting bar), slowMs (a read waiting this long draws 'slow'), and
  // optional keepSize (true: the window keeps the size it was given while the gauge shows,
  // the gauge centred in it, as the backup wizard's drive view does)
  constructor(config) {
    this.win = config.win;
    this.element = document.getElementById(config.gaugeId);
    this.title = this.win.querySelector(':scope > .win-title');
    this.parts = config.parts;
    this.states = config.states;
    this.expectedMs = config.expectedMs;
    this.slowMs = config.slowMs;
    this.keepSize = Boolean(config.keepSize);
    this.icon = this.element.querySelector('.load-gauge__icon');
    this.word = this.element.querySelector('.load-gauge__word');
    this.line = this.element.querySelector('.load-gauge__line');
    this.bar = this.element.querySelector('.load-gauge__bar');
    // the gauge stands in the parts' place
    this.shown = false;
    // the bar's timer while a read waits, and when that read began
    this.waitTimer = null;
    this.waitStarted = 0;
    // the timer that puts the parts in the gauge's place
    this.doneTimer = null;
    this.hideParts();
  }

  // Hides the title and the parts, and gives the window the gauge's size (unless keepSize).
  hideParts() {
    this.shown = true;
    this.element.style.display = '';
    this.title.style.display = 'none';
    this.parts.forEach(part => {
      part.style.display = 'none';
    });
    if (!this.keepSize) {
      Object.assign(this.win.style, LOADING_WINDOW_SIZE);
    }
  }

  // Shows the title and the parts in the gauge's place, the window back at its own size.
  showParts() {
    this.shown = false;
    this.element.style.display = 'none';
    this.title.style.display = '';
    this.parts.forEach(part => {
      part.style.display = '';
    });
    if (this.keepSize) {
      return;
    }
    Object.keys(LOADING_WINDOW_SIZE).forEach(property => {
      this.win.style[property] = '';
    });
  }

  // Draws a state at a percent, its line filled: draw('drawing', 100, { count: 8 })
  draw(stateName, percent, fill = {}) {
    const state = this.states[stateName];
    let line = state.line;
    Object.keys(fill).forEach(key => {
      line = line.replace(`<${key}>`, fill[key]);
    });
    this.element.classList.toggle('is-failed', state.tone === 'failed');
    this.element.classList.toggle('is-warn', state.tone === 'warn');
    this.icon.className = `load-gauge__icon ${state.icon}`;
    this.word.textContent = state.word;
    this.line.textContent = line;
    this.bar.style.width = `${percent}%`;
  }

  // The bar's percent while a read waits, rising ever slower towards WAIT_PERCENT:
  // 0 ms -> 0, expectedMs -> 57, 3 x that -> 86.
  waitingPercent(elapsedMs) {
    const expectedShare = elapsedMs / this.expectedMs;
    const filledShare = 1 - Math.exp(-expectedShare);
    const percent = WAIT_PERCENT * filledShare;
    return Math.round(percent);
  }

  // A read begins while the gauge shows: the bar from empty, moved every TICK_MS,
  // 'slow' once it has waited slowMs. Nothing once the parts are shown.
  start() {
    if (!this.shown) {
      return;
    }
    this.stopWaiting();
    this.waitStarted = Date.now();
    this.draw('asking', 0);
    this.waitTimer = setInterval(() => {
      const elapsedMs = Date.now() - this.waitStarted;
      let stateName = 'asking';
      if (elapsedMs >= this.slowMs) {
        stateName = 'slow';
      }
      this.draw(stateName, this.waitingPercent(elapsedMs));
    }, TICK_MS);
  }

  // stops moving the bar
  stopWaiting() {
    clearInterval(this.waitTimer);
    this.waitTimer = null;
  }

  // A step of a job the gauge follows (the Server window's Archive attach and detach) at
  // the percent the job has reached, the bar no longer moving on its own. Nothing once
  // the parts are shown. step('unlocking', 60, { detail: 'Unlocking the Archive' })
  step(stateName, percent, fill = {}) {
    if (!this.shown) {
      return;
    }
    this.stopWaiting();
    this.draw(stateName, percent, fill);
  }

  // A read ended in a state the gauge stays on (no answer, nothing to show), at a full
  // bar: show('offline', { seconds: 5 })
  show(stateName, fill = {}) {
    if (!this.shown) {
      return;
    }
    this.stopWaiting();
    this.draw(stateName, 100, fill);
  }

  // The read landed: the state at a full bar for DONE_MS, then the title and parts in
  // the gauge's place and onShown() (the window drawing what needs it in sight).
  finish(stateName, fill = {}, onShown = null) {
    if (!this.shown || this.doneTimer !== null) {
      return;
    }
    this.stopWaiting();
    this.draw(stateName, 100, fill);
    this.doneTimer = setTimeout(() => {
      this.doneTimer = null;
      this.showParts();
      if (onShown) {
        onShown();
      }
    }, DONE_MS);
  }

  // The window closed: no timer runs on.
  destroy() {
    this.stopWaiting();
    clearTimeout(this.doneTimer);
    this.doneTimer = null;
  }
}
