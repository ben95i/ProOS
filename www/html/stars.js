// Automate - animated stars background.
// new AnimatedBackground('star-field', level) then .activate(). pause() / resume()
// follow the activity timeout, setLevel() is the main menu's stars slider (0-255: 0 no
// twinkling, 255 fast, 128 the pace the timings below are written for), destroy()
// ends it. The still field is two square tiles of stars, each drawn once into a PNG and
// repeated over the page as a background; their sides share no factor, so the pattern
// does not visibly repeat, and a resize draws nothing. Over it a few stars twinkle, one
// random star at a time per slot: each is a small glowing dot whose brightness the
// compositor animates through one flicker, so nothing here runs per frame and the
// twinkling stays smooth while the page is busy. No canvas stays on the page, so nothing
// can come back blank after a lost GPU context, a hidden tab or a page the browser
// loaded ahead of time.

import { makeElement } from './utils.js';
import { logError } from './error.js';

const BG_STAR_DENSITY = 2500; // one star per this many pixels, over both tiles together
const BG_STAR_SIZE = 1.7;
// The tiles' sides in CSS pixels. Both are prime, so the two patterns line up again only
// every 509 × 383 px.
const BG_TILE_SIZES = [509, 383];
const MAX_PIXEL_RATIO = 1.5;

// How many stars can be mid-twinkle at once. With the waits between twinkles, about half
// are visible at any moment, so the effect stays subtle.
const MAX_TW_STARS = 24;
const TW_STAR_CLASS = 'twinkle-star';
const TW_LAYER_ID = 'twinkle-star-layer';
// a twinkling star's dot, sized like the field's stars so it reads as one of them
const TW_STAR_MIN_SIZE = 1.4;
const TW_STAR_SIZE_VARIANCE = 1.3;
// the brightness a twinkle rises to: most stay faint, a few flare near full
const TW_STAR_MIN_PEAK = 0.35;
const TW_STAR_PEAK_VARIANCE = 0.65;
// brightness swings inside one twinkle, the flicker the air gives a real star
const TW_STAR_MIN_FLICKERS = 2;
const TW_STAR_FLICKER_VARIANCE = 4;
// how far below the twinkle's rise and fall a flicker can dip, 0-1
const TW_STAR_FLICKER_DEPTH = 0.45;
// one twinkle's length
const TW_STAR_MIN_FRAMES = 90;
const TW_STAR_FRAME_VARIANCE = 150;
// a star's wait between twinkles
const TW_STAR_MIN_DELAY_FRAMES = 30;
const TW_STAR_DELAY_VARIANCE_FRAMES = 240;
const TW_STAR_FIRST_DELAY_FRAMES = 180;
// The stars slider's range: 0 is no twinkling, and above it the level sets the twinkle
// speed on a logarithmic scale, 1x at the middle (the timings above as written) up to
// TW_SPEED_REACH times as fast at full, and as slow again at the bottom.
const TW_LEVEL_OFF = 0;
const TW_LEVEL_MAX = 255;
const TW_SPEED_REACH = 4;
// Past the slider's middle the stars also grow: by full level the smallest dot is
// TW_SIZE_GROW_REACH times its written size and the random spread above it
// TW_SPREAD_GROW_REACH times, so a fast sky twinkles bigger and varies more in size.
// At and below the middle both stay as written.
const TW_SIZE_GROW_REACH = 1.5;
const TW_SPREAD_GROW_REACH = 3;
// A star's tint: mostly white, some faintly warm or cool, as real stars differ in
// temperature. The dot and its glow take it from the element's colour.
const TW_STAR_COLORS = ['#ffffff', '#ffffff', '#ffeedd', '#ddeeff'];

// lengths and delays count frames at this rate, so a twinkle looks the same on any screen
const FRAMES_PER_SECOND = 60;
const MS_PER_FRAME = 1000 / FRAMES_PER_SECOND;

// the pixel ratio the field's tiles are drawn at
function canvasPixelRatio() {
  return Math.min(window.devicePixelRatio || 1, MAX_PIXEL_RATIO);
}

// A slider level above 0 as a twinkle speed factor, every length and wait divided by it:
// twinkleSpeedFactor(128) is about 1, twinkleSpeedFactor(255) is TW_SPEED_REACH and
// twinkleSpeedFactor(1) nearly 1 / TW_SPEED_REACH.
function twinkleSpeedFactor(level) {
  const halfRange = TW_LEVEL_MAX / 2;
  const fromMiddle = (level - halfRange) / halfRange;
  return TW_SPEED_REACH ** fromMiddle;
}

// How far past the slider's middle a level is, 0 at or below it up to 1 at full: the
// fraction of the stars' size growth. twinkleGrowFraction(128) is about 0, and
// twinkleGrowFraction(255) is 1.
function twinkleGrowFraction(level) {
  const halfRange = TW_LEVEL_MAX / 2;
  const pastMiddle = level - halfRange;
  if (pastMiddle <= 0) {
    return 0;
  }
  return pastMiddle / halfRange;
}

// Draws one tile of the still field: starCount stars on a grid of roughly square cells, one
// star per cell at a random place inside it, so no star is cut by the tile's edge. Answers
// { url, size }, an object URL of the tile's PNG and its side in CSS pixels, or null when
// the browser could not encode it. drawFieldTile(509, 1.5, 51)
async function drawFieldTile(tileSize, pixelRatio, starCount) {
  // a whole number of canvas pixels, so the tile is shown at exactly one per device pixel
  const pixelSize = Math.round(tileSize * pixelRatio);
  const cssSize = pixelSize / pixelRatio;
  const canvas = document.createElement('canvas');
  canvas.width = pixelSize;
  canvas.height = pixelSize;
  const ctx = canvas.getContext('2d');
  ctx.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
  ctx.fillStyle = '#fff';
  const columns = Math.max(1, Math.round(Math.sqrt(starCount)));
  const rows = Math.max(1, Math.ceil(starCount / columns));
  const cells = columns * rows;
  const cellWidth = cssSize / columns;
  const cellHeight = cssSize / rows;
  for (let index = 0; index < starCount; index++) {
    // any spare cells are spread through the grid
    const cell = ~~(index * cells / starCount);
    const column = cell % columns;
    const row = ~~(cell / columns);
    const starSize = Math.random() * BG_STAR_SIZE;
    const offsetX = Math.random() * (cellWidth - starSize);
    const offsetY = Math.random() * (cellHeight - starSize);
    const starX = (column * cellWidth) + offsetX;
    const starY = (row * cellHeight) + offsetY;
    ctx.globalAlpha = Math.random();
    ctx.fillRect(starX, starY, starSize, starSize);
  }
  const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
  // frees the canvas's pixels now rather than at the next garbage collection
  canvas.width = 0;
  canvas.height = 0;
  if (!blob) {
    return null;
  }
  return { url: URL.createObjectURL(blob), size: cssSize };
}

// releases the tiles' object URLs: [{ url, size }]
function revokeTiles(tiles) {
  tiles.forEach(tile => URL.revokeObjectURL(tile.url));
}

// One twinkling star: a dot that brightens out of the field at a random place, flickers,
// fades back to nothing, waits, then twinkles again somewhere else. Its stylesheet keeps
// it unseen between twinkles, so only the animation ever shows it.
// launch(delayFrames) starts a twinkle and stop() ends it.
class TwinkleStar {
  // Its dot goes into the layer the stars share; readTuning answers the current slider
  // tuning, { speed, minSize, sizeSpread }, read afresh at each launch so the slider
  // steers every next twinkle.
  constructor(layer, readTuning) {
    this.element = makeElement('div', TW_STAR_CLASS);
    this.animation = null;
    this.readTuning = readTuning;
    // the wait before the running twinkle, in ms, for restartWait()
    this.delayMs = 0;
    layer.appendChild(this.element);
  }

  // Moves the star to a new random place, size and tint, the size drawn from the
  // tuning's grown range past the slider's middle. The place is a percentage of the
  // layer, so a resize keeps every star on the window without moving it by hand.
  place(tuning) {
    const size = (Math.random() * tuning.sizeSpread) + tuning.minSize;
    const left = Math.random() * 100;
    const top = Math.random() * 100;
    const colorIndex = ~~(Math.random() * TW_STAR_COLORS.length);
    const style = this.element.style;
    style.width = `${size}px`;
    style.height = `${size}px`;
    style.left = `${left}%`;
    style.top = `${top}%`;
    style.color = TW_STAR_COLORS[colorIndex];
  }

  // One twinkle's brightness over time, as opacity keyframes: a rise to a random peak
  // and back down (the sine envelope), with each flicker's random dip cut into it, and
  // both ends unseen. Eased per keyframe, so the flickers swing smoothly.
  static twinkleKeyframes() {
    const peak = (Math.random() * TW_STAR_PEAK_VARIANCE) + TW_STAR_MIN_PEAK;
    const flickers = ~~(Math.random() * TW_STAR_FLICKER_VARIANCE) + TW_STAR_MIN_FLICKERS;
    // two keyframes per flicker, its bright and dim halves
    const innerCount = flickers * 2;
    const lastIndex = innerCount + 1;
    const keyframes = [{ opacity: 0, easing: 'ease-in-out' }];
    for (let index = 1; index <= innerCount; index++) {
      const envelope = Math.sin(Math.PI * index / lastIndex);
      const dip = Math.random() * TW_STAR_FLICKER_DEPTH;
      const brightness = peak * envelope * (1 - dip);
      keyframes.push({ opacity: brightness, easing: 'ease-in-out' });
    }
    keyframes.push({ opacity: 0 });
    return keyframes;
  }

  // Twinkles once at a new random place after delayFrames, unseen until then and after.
  // The wait shrinks by the whole speed factor but the twinkle's length only by its
  // square root, so a higher level quickens each twinkle and also lights more stars at
  // once, instead of only playing the same picture faster.
  launch(delayFrames) {
    this.stop();
    const tuning = this.readTuning();
    this.place(tuning);
    const speed = tuning.speed;
    const lengthSpeed = Math.sqrt(speed);
    const frames = ((Math.random() * TW_STAR_FRAME_VARIANCE) + TW_STAR_MIN_FRAMES) / lengthSpeed;
    this.delayMs = (delayFrames / speed) * MS_PER_FRAME;
    this.animation = this.element.animate(TwinkleStar.twinkleKeyframes(), {
      duration: frames * MS_PER_FRAME,
      delay: this.delayMs
    });
    this.animation.onfinish = () => this.launch(TwinkleStar.nextDelayFrames());
  }

  // The slider moved: a star still waiting out its delay starts a fresh wait at the new
  // speed, so the change is felt at once; one mid-twinkle finishes at its own pace and
  // follows at its next launch.
  restartWait() {
    if (!this.animation) {
      return;
    }
    const playedMs = this.animation.currentTime;
    const stillWaiting = playedMs !== null && playedMs < this.delayMs;
    if (stillWaiting) {
      this.launch(TwinkleStar.nextDelayFrames());
    }
  }

  // a star's wait between twinkles, in frames
  static nextDelayFrames() {
    return Math.random() * TW_STAR_DELAY_VARIANCE_FRAMES + TW_STAR_MIN_DELAY_FRAMES;
  }

  // ends the twinkle, if there is one, leaving the star unseen
  stop() {
    if (this.animation) {
      this.animation.onfinish = null;
      this.animation.cancel();
      this.animation = null;
    }
  }
}

export default class AnimatedBackground {

  // level is the user's setting, the stars slider's 0-255: 0 leaves the field on screen
  // with nothing moving.
  constructor(fieldId, level) {
    this.twinkleLevel = TW_LEVEL_OFF;
    this.twinkleSpeed = 1;
    this.twinkleMinSize = TW_STAR_MIN_SIZE;
    this.twinkleSizeSpread = TW_STAR_SIZE_VARIANCE;
    this.applyLevel(level);
    this.field = document.getElementById(fieldId);
    this.twinkleStars = [];
    // inside the field, which clips the twinkling stars to the window so they can never
    // widen the page
    this.starLayer = makeElement('div');
    this.starLayer.id = TW_LAYER_ID;
    this.starLayer.style.display = 'none';
    this.field.appendChild(this.starLayer);
    this.running = false;
    // the tiles on the field, [{ url, size }], and the pixel ratio they were drawn at
    this.fieldTiles = [];
    this.fieldRatio = 0;
    // counts the field's draws, so one overtaken by a newer draw or destroy() is dropped
    this.fieldDrawCount = 0;
    // a burst of resize events is folded into the next frame
    this.resizePending = false;
    this.onResize = this.onResize.bind(this);
  }

  // draws the field and, at a level above 0, starts the twinkling
  activate() {
    window.addEventListener('resize', this.onResize);
    this.fitToWindow();
    if (this.twinkleLevel !== TW_LEVEL_OFF) {
      this.startTwinkling(TW_STAR_FIRST_DELAY_FRAMES);
    }
  }

  // Keeps the level, its speed factor and the stars' size range, grown past the
  // slider's middle; an unreadable level counts as off.
  applyLevel(level) {
    const levelNumber = Number(level);
    if (!Number.isFinite(levelNumber) || levelNumber <= TW_LEVEL_OFF) {
      this.twinkleLevel = TW_LEVEL_OFF;
      return;
    }
    this.twinkleLevel = levelNumber;
    this.twinkleSpeed = twinkleSpeedFactor(levelNumber);
    const growFraction = twinkleGrowFraction(levelNumber);
    const sizeGrowth = (TW_SIZE_GROW_REACH - 1) * growFraction;
    const spreadGrowth = (TW_SPREAD_GROW_REACH - 1) * growFraction;
    this.twinkleMinSize = TW_STAR_MIN_SIZE * (1 + sizeGrowth);
    this.twinkleSizeSpread = TW_STAR_SIZE_VARIANCE * (1 + spreadGrowth);
  }

  // the stars' view of the slider: the twinkle speed and size range the level set
  twinkleTuning() {
    return {
      speed: this.twinkleSpeed,
      minSize: this.twinkleMinSize,
      sizeSpread: this.twinkleSizeSpread
    };
  }

  // The user's setting, the main menu's stars slider. At a new pace the waiting stars
  // start their waits again, so dragging the slider is felt at once.
  setLevel(level) {
    this.applyLevel(level);
    if (this.twinkleLevel === TW_LEVEL_OFF) {
      this.pause();
      return;
    }
    if (this.running) {
      this.twinkleStars.forEach(star => star.restartWait());
    } else {
      this.resume();
    }
  }

  // folds a burst of resize events into one fit
  onResize() {
    if (this.resizePending) {
      return;
    }
    this.resizePending = true;
    requestAnimationFrame(() => {
      this.resizePending = false;
      this.fitToWindow();
    });
  }

  // stops the twinkling, leaving the still field on screen
  pause() {
    this.running = false;
    this.twinkleStars.forEach(star => star.stop());
    this.starLayer.style.display = 'none';
  }

  // restarts the twinkling unless the user has it off or it is already running
  resume() {
    if (this.twinkleLevel === TW_LEVEL_OFF || this.running) {
      return;
    }
    // fresh delays, so the stars do not all twinkle at once
    this.startTwinkling(0);
  }

  // Shows the stars and twinkles each after a random wait: up to firstDelayFrames, or
  // the usual wait between twinkles when that is 0.
  startTwinkling(firstDelayFrames) {
    this.running = true;
    this.starLayer.style.display = 'block';
    while (this.twinkleStars.length < MAX_TW_STARS) {
      this.twinkleStars.push(new TwinkleStar(this.starLayer, () => this.twinkleTuning()));
    }
    this.twinkleStars.forEach(star => {
      let delayFrames = TwinkleStar.nextDelayFrames();
      if (firstDelayFrames > 0) {
        delayFrames = Math.random() * firstDelayFrames;
      }
      star.launch(delayFrames);
    });
  }

  // ends the instance, dropping a draw still under way
  destroy() {
    window.removeEventListener('resize', this.onResize);
    this.pause();
    this.fieldDrawCount += 1;
    revokeTiles(this.fieldTiles);
    this.fieldTiles = [];
  }

  // Sizes the field to the window, and draws its tiles again only when the pixel ratio
  // changed (a zoom, or a move to another screen).
  fitToWindow() {
    this.field.style.width = `${window.innerWidth}px`;
    this.field.style.height = `${window.innerHeight}px`;
    const pixelRatio = canvasPixelRatio();
    if (pixelRatio !== this.fieldRatio) {
      this.fieldRatio = pixelRatio;
      this.drawField(pixelRatio);
    }
  }

  // Draws both tiles and lays them over the field, the old tiles staying until the new
  // ones are ready. A draw overtaken by a newer one or by destroy() is thrown away.
  async drawField(pixelRatio) {
    this.fieldDrawCount += 1;
    const drawNumber = this.fieldDrawCount;
    const starsPerArea = BG_STAR_DENSITY * BG_TILE_SIZES.length;
    const tiles = await Promise.all(BG_TILE_SIZES.map(tileSize => {
      const tileArea = tileSize * tileSize;
      const starCount = ~~(tileArea / starsPerArea);
      return drawFieldTile(tileSize, pixelRatio, starCount);
    }));
    const drawnTiles = tiles.filter(tile => tile !== null);
    if (drawNumber !== this.fieldDrawCount) {
      revokeTiles(drawnTiles);
      return;
    }
    if (drawnTiles.length !== tiles.length) {
      revokeTiles(drawnTiles);
      logError('drawing the star field', 'the browser could not encode a tile');
      // the next resize tries again
      this.fieldRatio = 0;
      return;
    }
    const images = drawnTiles.map(tile => `url("${tile.url}")`);
    const sizes = drawnTiles.map(tile => `${tile.size}px ${tile.size}px`);
    this.field.style.backgroundImage = images.join(', ');
    this.field.style.backgroundSize = sizes.join(', ');
    revokeTiles(this.fieldTiles);
    this.fieldTiles = drawnTiles;
  }
}
