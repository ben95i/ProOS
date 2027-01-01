// Automate - animated stars background. The still field is two tiles of stars, each
// drawn once into a PNG and laid over the page in rows, and over it a few stars twinkle or,
// in the slider's warp zone, fly outward from the centre. Each moving star is a dot run
// by one compositor animation at a time, so nothing here runs per frame and no canvas
// stays on the page. Every run is timed to end on a shared beat (LAUNCH_BEAT_MS), so the
// page wakes for the stars once a beat, not on every frame.
// See www/CLAUDE.md, *Stars*.

import { makeElement } from './utils.js';
import { logError } from './error.js';

const BG_STAR_DENSITY = 2300; // one star per this many pixels, over both tiles together
const BG_STAR_SIZE = 1.8;
// The least two stars of one tile are apart, in CSS pixels. A close pair is what the eye
// picks out of each copy of the tile, so a tile holds none.
const BG_STAR_MIN_GAP = 20;
// The tiles' sizes in CSS pixels, wide and low. A tile is laid in rows, each row from a
// start of its own, so its width is how far apart a star's copies are in one row.
const BG_TILE_SIZES = [
  {
    width: 1021,
    height: 211
  },
  {
    width: 769,
    height: 193
  }
];
const MAX_PIXEL_RATIO = 1.5;
// the layer holding the tiles, faded away while the flying stars run (its transition is
// in the stylesheet)
const BG_TILES_ID = 'star-field-tiles';

// The twinkling stars: one per TW_STAR_AREA CSS pixels of the field, so a large window
// twinkles as much as a phone, from TW_LEAST_STARS up to TW_MOST_STARS. The warp zone's
// flying stars count the least in too, see warpStarCount().
const TW_STAR_AREA = 16000;
const TW_LEAST_STARS = 24;
const TW_MOST_STARS = 240;
const TW_STAR_CLASS = 'twinkle-star';
const TW_LAYER_ID = 'twinkle-star-layer';
// a twinkling star's dot, sized like the field's stars so it reads as one of them
const TW_STAR_MIN_SIZE = 1.3;
const TW_STAR_SIZE_VARIANCE = 1.2;
// the brightness a twinkle rises to, from faint to full (a peak over 1 holds at full)
const TW_STAR_MIN_PEAK = 0.45;
const TW_STAR_PEAK_VARIANCE = 0.70;
// brightness swings inside one twinkle, the flicker the air gives a real star
const TW_STAR_MIN_FLICKERS = 2;
const TW_STAR_FLICKER_VARIANCE = 6;
// how far below the twinkle's rise and fall a flicker can dip, 0-1
const TW_STAR_FLICKER_DEPTH = 0.65;
// each swing's easing, so the flickers swing smoothly
const TW_FLICKER_EASING = 'ease-in-out';
// The least one flicker may run, in frames at the written pace; a higher speed shortens
// it in step with the speed. It caps how many flickers a twinkle holds, so no star
// flickers faster than the set rate however short its twinkle (see twinkleKeyframes()).
const TW_FLICKER_MIN_FRAMES = 50;
// one twinkle's length
const TW_STAR_MIN_FRAMES = 90;
const TW_STAR_FRAME_VARIANCE = 210;
// a star's wait between twinkles
const TW_STAR_MIN_DELAY_FRAMES = 30;
const TW_STAR_DELAY_VARIANCE_FRAMES = 240;
const TW_STAR_FIRST_DELAY_FRAMES = 180;
// The stars slider's range, in two zones split at its middle, the warp zone past it. In
// the twinkle zone the speed runs on a logarithmic scale up to TW_SPEED_REACH times the
// written pace, and through its upper half the dots grow by the two GROW_REACH factors.
const TW_LEVEL_OFF = 0;
const TW_LEVEL_MAX = 255;
// the slider's middle, the twinkle zone's top: the default level sits exactly here, at
// full twinkling with the flying stars still off
const TW_LEVEL_HALF = 128;
const TW_SPEED_REACH = 6;
const TW_SIZE_GROW_REACH = 1.5;
const TW_SPREAD_GROW_REACH = 3;

// The most flying stars the warp zone runs, so a very large window stays within what
// the compositor moves smoothly. A flight's base length runs from WARP_SLOWEST_FRAMES
// down to WARP_FASTEST_FRAMES at full, each flight's own spread by WARP_LENGTH_SPREAD.
const WARP_MOST_STARS = 640;
// the flying stars as a share of the stars the twinkle zone shows, a little fewer
const WARP_STAR_SHARE = 0.85;
const WARP_STAR_CLASS = 'warp-star';
const WARP_LAYER_ID = 'warp-star-layer';
const WARP_STAR_MIN_SIZE = 1.2;
const WARP_STAR_SIZE_VARIANCE = 1.2;
const WARP_SLOWEST_FRAMES = 1200;
const WARP_FASTEST_FRAMES = 230;
const WARP_LENGTH_SPREAD = 0.5;
// where a flight begins, as a share of the edge distance, and how far past the window's
// corner it ends, so a star has fully left the screen before it starts again
const WARP_START_SHARE_MIN = 0.05;
const WARP_START_SHARE_SPREAD = 0.35;
const WARP_END_MARGIN_PX = 40;
// A star's scale setting off and arriving, growing as a star passing the viewer does. It
// never sets off below its own size: a dot shrunk under a pixel blinks as it moves.
const WARP_START_SCALE = 1;
const WARP_END_SCALE = 2.2;
// a flight's brightness, faint to full, faded in over the flight's first share
const WARP_PEAK_MIN = 0.5;
const WARP_PEAK_SPREAD = 0.5;
const WARP_FADE_IN_SHARE = 0.25;
// slow leaving the centre and fast at the edge, as perspective moves a passing star
const WARP_EASING = 'cubic-bezier(0.55, 0, 1, 0.45)';
// A star's tint: mostly white, some faintly warm or cool, as real stars differ in
// temperature. The dot and its glow take it from the element's colour.
const TW_STAR_COLORS = ['#ffffff', '#ffffff', '#ffeedd', '#ddeeff'];

// lengths and delays count frames at this rate, so a twinkle looks the same on any screen
const FRAMES_PER_SECOND = 60;
const MS_PER_FRAME = 1000 / FRAMES_PER_SECOND;

// Every run ends on a multiple of this on the page's animation timeline, so the page
// wakes for the stars this often and no more. A longer beat wakes it less, but each
// flight then rests longer before it sets off and fewer stars are in flight at once.
const LAUNCH_BEAT_MS = 250;

// the class the field has while its size changes, under which stars.css fades it out
const FIELD_RESIZING_CLASS = 'star-field--resizing';
// How long the field's size must stand still before the stars are fitted to it and faded
// back in, in ms. Longer than the stylesheet's fade out, so the fit is never seen.
const RESIZE_SETTLE_MS = 250;

// the pixel ratio the field's tiles are drawn at
function canvasPixelRatio() {
  return Math.min(window.devicePixelRatio || 1, MAX_PIXEL_RATIO);
}

// A slider level above 0 as a twinkle speed factor, every length and wait divided by it.
// The level is capped at the twinkle zone's top, the pace a twinkle finishing in the warp
// zone keeps.
// twinkleSpeedFactor(TW_LEVEL_HALF / 2) -> 1; twinkleSpeedFactor(TW_LEVEL_HALF) -> TW_SPEED_REACH
function twinkleSpeedFactor(level) {
  const zoneMiddle = TW_LEVEL_HALF / 2;
  const cappedLevel = Math.min(level, TW_LEVEL_HALF);
  const fromMiddle = (cappedLevel - zoneMiddle) / zoneMiddle;
  return TW_SPEED_REACH ** fromMiddle;
}

// How far into the twinkle zone's upper half a level is, 0 at or below the zone's
// middle up to 1 from the zone's top on: the fraction of the stars' size growth.
// twinkleGrowFraction(TW_LEVEL_HALF / 2) -> 0; twinkleGrowFraction(TW_LEVEL_HALF) -> 1
function twinkleGrowFraction(level) {
  const zoneMiddle = TW_LEVEL_HALF / 2;
  const cappedLevel = Math.min(level, TW_LEVEL_HALF);
  const pastMiddle = cappedLevel - zoneMiddle;
  if (pastMiddle <= 0) {
    return 0;
  }
  return pastMiddle / zoneMiddle;
}

// How far into the warp zone a level is, 0 at or below the slider's middle up to 1 at
// full: the flying stars' pace. warpSpeedFraction(128) is 0, and warpSpeedFraction(255)
// is 1.
function warpSpeedFraction(level) {
  const pastHalf = level - TW_LEVEL_HALF;
  if (pastHalf <= 0) {
    return 0;
  }
  const zoneRange = TW_LEVEL_MAX - TW_LEVEL_HALF;
  return pastHalf / zoneRange;
}

// How many stars the warp zone flies over a field of the given size in CSS px: a share
// (WARP_STAR_SHARE) of the twinkling stars it takes over from and the still field's stars,
// which the zone fades away. Capped at WARP_MOST_STARS.
// warpStarCount(490, 920) -> 187
function warpStarCount(fieldWidth, fieldHeight) {
  const fieldArea = fieldWidth * fieldHeight;
  const fieldStars = fieldArea / BG_STAR_DENSITY;
  const shownStars = TW_LEAST_STARS + fieldStars;
  const flyingStars = Math.round(shownStars * WARP_STAR_SHARE);
  return Math.min(flyingStars, WARP_MOST_STARS);
}

// How many stars twinkle over a field of the given size in CSS px: one per TW_STAR_AREA,
// kept between TW_LEAST_STARS and TW_MOST_STARS.
// twinkleStarCount(1500, 1400) -> 131
function twinkleStarCount(fieldWidth, fieldHeight) {
  const fieldArea = fieldWidth * fieldHeight;
  const areaStars = Math.round(fieldArea / TW_STAR_AREA);
  const atLeast = Math.max(areaStars, TW_LEAST_STARS);
  return Math.min(atLeast, TW_MOST_STARS);
}

// Draws one tile of the still field: starCount stars, one per cell of a grid, each at a
// random place that keeps half of BG_STAR_MIN_GAP from its cell's edges. Answers an object
// URL of the tile's PNG and its size in CSS pixels, or null when the browser could not
// encode it.
// drawFieldTile({ width: 1021, height: 211 }, 1.5, 47) -> { url, width, height }
async function drawFieldTile(tileSize, pixelRatio, starCount) {
  // a whole number of canvas pixels, so the tile is shown at exactly one per device pixel
  const pixelWidth = Math.round(tileSize.width * pixelRatio);
  const pixelHeight = Math.round(tileSize.height * pixelRatio);
  const cssWidth = pixelWidth / pixelRatio;
  const cssHeight = pixelHeight / pixelRatio;
  const canvas = document.createElement('canvas');
  canvas.width = pixelWidth;
  canvas.height = pixelHeight;
  const ctx = canvas.getContext('2d');
  ctx.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
  ctx.fillStyle = '#fff';
  // a grid of cells about as wide as they are high, whatever the tile's shape
  const widthOverHeight = cssWidth / cssHeight;
  const columns = Math.max(1, Math.round(Math.sqrt(starCount * widthOverHeight)));
  const rows = Math.max(1, Math.ceil(starCount / columns));
  const cells = columns * rows;
  const cellWidth = cssWidth / columns;
  const cellHeight = cssHeight / rows;
  const cellMargin = BG_STAR_MIN_GAP / 2;
  for (let index = 0; index < starCount; index++) {
    // any spare cells are spread through the grid
    const cell = ~~(index * cells / starCount);
    const column = cell % columns;
    const row = ~~(cell / columns);
    const starSize = Math.random() * BG_STAR_SIZE;
    // The room the star has inside its cell's margins. The margins of two cells side by
    // side, in one copy of the tile or in two, add up to the gap.
    const roomX = Math.max(0, cellWidth - BG_STAR_MIN_GAP - starSize);
    const roomY = Math.max(0, cellHeight - BG_STAR_MIN_GAP - starSize);
    const offsetX = cellMargin + (Math.random() * roomX);
    const offsetY = cellMargin + (Math.random() * roomY);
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
  return { url: URL.createObjectURL(blob), width: cssWidth, height: cssHeight };
}

// releases the tiles' object URLs: [{ url, width, height }]
function revokeTiles(tiles) {
  tiles.forEach(tile => URL.revokeObjectURL(tile.url));
}

// The time on the page's animation timeline, in ms, the clock every run is started on
// and the beat is counted on. It moves once per frame, so every star launched in one
// frame reads the same time.
function timelineNowMs() {
  const timelineMs = document.timeline.currentTime;
  if (timelineMs === null) {
    return performance.now();
  }
  return timelineMs;
}

// How long a run of runMs, set off at nowMs, must rest first to end on a beat, in ms:
// with a beat of 250, restToBeat(1000, 3100) is 150, as 1000 + 150 + 3100 is 4250.
function restToBeat(nowMs, runMs) {
  const endMs = nowMs + runMs;
  const pastBeatMs = endMs % LAUNCH_BEAT_MS;
  if (pastBeatMs === 0) {
    return 0;
  }
  return LAUNCH_BEAT_MS - pastBeatMs;
}

// The wait nearest to waitMs that ends a twinkle of lengthMs, set off at nowMs, on a
// beat: the wait moves at most half a beat either way, or to the next beat when the
// nearer one would need a wait below nothing.
// waitToBeat(1000, 400, 900) -> 350 with a beat of 250, as 1000 + 350 + 900 is 2250
function waitToBeat(nowMs, waitMs, lengthMs) {
  const longerByMs = restToBeat(nowMs, waitMs + lengthMs);
  const shorterByMs = LAUNCH_BEAT_MS - longerByMs;
  const shorterWaitMs = waitMs - shorterByMs;
  if (longerByMs <= shorterByMs || shorterWaitMs < 0) {
    return waitMs + longerByMs;
  }
  return shorterWaitMs;
}

// The keyframes a flight hands the engine, which copies them, so every launch fills in
// the same few objects and none is made per launch. The four are resting unseen at the
// start point, setting off, faded in and arrived.
const WARP_KEYFRAMES = [
  {
    transform: '',
    opacity: 0,
    offset: 0
  },
  {
    transform: '',
    opacity: 0,
    offset: 0,
    easing: WARP_EASING
  },
  {
    opacity: 0,
    offset: 0
  },
  {
    transform: '',
    opacity: 0,
    offset: 1
  }
];
// One launch's whole length, its rest or wait included, in ms.
const LAUNCH_TIMING = { duration: 0 };
// A twinkle's keyframes, one array per number of flickers it can hold, all sharing the
// same keyframe objects. TW_KEYFRAME_SETS[3] holds the wait's keyframe, the twinkle's
// first, two per flicker and its last.
const TW_KEYFRAME_SETS = twinkleKeyframeSets();

// Builds TW_KEYFRAME_SETS. The most flickers one twinkle can hold is what
// twinkleKeyframes() can pick at most.
function twinkleKeyframeSets() {
  const mostFlickers = TW_STAR_MIN_FLICKERS + TW_STAR_FLICKER_VARIANCE;
  const waitKeyframe = { opacity: 0, offset: 0 };
  const firstKeyframe = { opacity: 0, offset: 0, easing: TW_FLICKER_EASING };
  const lastKeyframe = { opacity: 0, offset: 1 };
  const flickerKeyframes = [];
  // two keyframes per flicker, its bright and dim halves
  const mostFlickerKeyframes = mostFlickers * 2;
  for (let index = 0; index < mostFlickerKeyframes; index++) {
    flickerKeyframes.push({ opacity: 0, offset: 0, easing: TW_FLICKER_EASING });
  }
  const keyframeSets = [];
  for (let flickers = 1; flickers <= mostFlickers; flickers++) {
    const flickerCount = flickers * 2;
    const ownKeyframes = flickerKeyframes.slice(0, flickerCount);
    keyframeSets[flickers] = [waitKeyframe, firstKeyframe, ...ownKeyframes, lastKeyframe];
  }
  return keyframeSets;
}

// One twinkle's brightness over time, filled into one of the shared TW_KEYFRAME_SETS: a
// rise to a random peak and back, with each flicker's random dip cut into it. Below the
// written pace the flicker eases off, and a short twinkle carries fewer flickers.
// twinkleKeyframes(1, 200) -> [{ opacity: 0 }, { opacity: 0, easing }, { opacity: 0.31, easing }, ..., { opacity: 0 }]
function twinkleKeyframes(speed, frames) {
  const peak = (Math.random() * TW_STAR_PEAK_VARIANCE) + TW_STAR_MIN_PEAK;
  const flickerShare = Math.min(1, speed);
  const flickerSpread = TW_STAR_FLICKER_VARIANCE * flickerShare;
  const pickedFlickers = ~~(Math.random() * flickerSpread) + TW_STAR_MIN_FLICKERS;
  const leastFlickerFrames = TW_FLICKER_MIN_FRAMES / speed;
  const mostFlickers = Math.floor(frames / leastFlickerFrames);
  const flickers = Math.max(1, Math.min(pickedFlickers, mostFlickers));
  const keyframes = TW_KEYFRAME_SETS[flickers];
  // two keyframes per flicker, its bright and dim halves; the twinkle's own keyframes
  // follow the wait's, so its keyframe `index` is the set's `index + 1`
  const innerCount = flickers * 2;
  const lastIndex = innerCount + 1;
  for (let index = 1; index <= innerCount; index++) {
    const envelope = Math.sin(Math.PI * index / lastIndex);
    const dip = Math.random() * TW_STAR_FLICKER_DEPTH * flickerShare;
    const brightness = peak * envelope * (1 - dip);
    keyframes[index + 1].opacity = brightness;
  }
  return keyframes;
}

// Places a twinkle's keyframes (from twinkleKeyframes()) in time: the unseen wait of
// waitMs first, then the twinkle's own keyframes spaced evenly over its lengthMs.
// A twinkle of 1 flicker with waitMs 100 and lengthMs 300 gets the offsets 0, 0.25, 0.5, 0.75, 1.
function timeTwinkleKeyframes(keyframes, waitMs, lengthMs) {
  const wholeMs = waitMs + lengthMs;
  const waitShare = waitMs / wholeMs;
  const lengthShare = lengthMs / wholeMs;
  // the twinkle's own keyframes: all but the wait's
  const lastIndex = keyframes.length - 2;
  for (let index = 0; index < lastIndex; index++) {
    const twinkleShare = index / lastIndex;
    keyframes[index + 1].offset = waitShare + (lengthShare * twinkleShare);
  }
  keyframes[lastIndex + 1].offset = 1;
}

// a star's wait between twinkles, in frames
function nextDelayFrames() {
  return Math.random() * TW_STAR_DELAY_VARIANCE_FRAMES + TW_STAR_MIN_DELAY_FRAMES;
}

// One kind of star's layer inside the field, rendered only while one of its stars is
// mid-run, so stars between runs take no layout or paint and keep no layer. Its stars
// report their runs with starBegan() and starEnded().
class StarLayer {
  constructor(field, layerId) {
    this.element = makeElement('div');
    this.element.id = layerId;
    this.element.style.display = 'none';
    this.liveStars = 0;
    field.appendChild(this.element);
  }

  // a star of the layer left its rest
  starBegan() {
    if (this.liveStars === 0) {
      this.element.style.display = 'block';
    }
    this.liveStars += 1;
  }

  // a star of the layer came to rest
  starEnded() {
    this.liveStars -= 1;
    if (this.liveStars === 0) {
      this.element.style.display = 'none';
    }
  }
}

// What both kinds of animated star share: a dot in its kind's layer, one compositor
// animation kept for life, and the slider's tuning, read afresh at each launch. The star
// is its animation's own finish listener, so chaining the runs makes no function per run.
class AnimatedStar {
  constructor(layer, className, tuning) {
    this.layer = layer;
    this.element = makeElement('div', className);
    this.animation = null;
    this.tuning = tuning;
    this.live = false;
    layer.element.appendChild(this.element);
  }

  // gives the dot a new random size and tint from the given range
  paintDot(minSize, sizeSpread) {
    const size = (Math.random() * sizeSpread) + minSize;
    const colorIndex = ~~(Math.random() * TW_STAR_COLORS.length);
    const style = this.element.style;
    style.width = `${size}px`;
    style.height = `${size}px`;
    style.color = TW_STAR_COLORS[colorIndex];
  }

  // is the star between runs?
  idle() {
    return !this.live;
  }

  // Starts the star's next run, as begun at startMs on the page's timeline. A run cut
  // short is cancelled first, as play() rewinds only a finished or idle animation, and the
  // timing is set after the rewind, as a longer one given at the end would resume the run.
  run(keyframes, timing, startMs) {
    if (this.animation === null) {
      this.animation = this.element.animate(keyframes, timing);
      this.animation.addEventListener('finish', this);
    } else {
      if (this.animation.playState !== 'finished') {
        this.animation.cancel();
      }
      this.animation.play();
      const effect = this.animation.effect;
      effect.setKeyframes(keyframes);
      effect.updateTiming(timing);
    }
    this.animation.startTime = startMs;
    if (!this.live) {
      this.live = true;
      this.layer.starBegan();
    }
  }

  // The animation's finish event: the run ended on its own, so the star sets off again
  // (relaunch() is each kind's own). A finish that reaches the star after it was
  // stopped or launched again is not its present run's, and is dropped.
  handleEvent() {
    if (this.animation.playState !== 'finished') {
      return;
    }
    this.relaunch();
  }

  // ends the run, if there is one, leaving the star unseen and at rest
  stop() {
    if (this.animation !== null) {
      this.animation.cancel();
    }
    if (this.live) {
      this.live = false;
      this.layer.starEnded();
    }
  }

  // takes the star off the page for good
  remove() {
    this.stop();
    this.element.remove();
  }
}

// One twinkling star: a dot that waits unseen at a random place, brightens out of the
// field there, flickers and fades back to nothing, then does so again somewhere else.
// The wait is the first part of the twinkle's own animation.
class TwinkleStar extends AnimatedStar {
  constructor(layer, tuning) {
    super(layer, TW_STAR_CLASS, tuning);
    // the wait the running twinkle began with, in ms, for restartWait()
    this.waitMs = 0;
  }

  // Moves the star to a new random place, size and tint, the size drawn from the tuning's
  // range. The place is a percentage of the layer, so a resize keeps every star on the
  // window without moving it by hand.
  place() {
    this.paintDot(this.tuning.minSize, this.tuning.sizeSpread);
    const left = Math.random() * 100;
    const top = Math.random() * 100;
    const style = this.element.style;
    style.left = `${left}%`;
    style.top = `${top}%`;
  }

  // Twinkles once at a new random place after about delayFrames, or refuses in the warp
  // zone, which ends the chain. The wait shrinks by the whole speed factor but the length
  // only by its square root, so a higher level also lights more stars at once.
  launch(delayFrames) {
    if (this.tuning.warpFrames !== 0) {
      this.stop();
      return;
    }
    this.place();
    const speed = this.tuning.speed;
    const lengthSpeed = Math.sqrt(speed);
    const frames = ((Math.random() * TW_STAR_FRAME_VARIANCE) + TW_STAR_MIN_FRAMES) / lengthSpeed;
    const lengthMs = frames * MS_PER_FRAME;
    const askedWaitMs = (delayFrames / speed) * MS_PER_FRAME;
    const nowMs = timelineNowMs();
    this.waitMs = waitToBeat(nowMs, askedWaitMs, lengthMs);
    const keyframes = twinkleKeyframes(speed, frames);
    timeTwinkleKeyframes(keyframes, this.waitMs, lengthMs);
    LAUNCH_TIMING.duration = this.waitMs + lengthMs;
    this.run(keyframes, LAUNCH_TIMING, nowMs);
  }

  // the twinkle ended: the next one follows after the usual wait
  relaunch() {
    this.launch(nextDelayFrames());
  }

  // The slider moved: a star with no twinkle sets off again, and one still in its wait
  // starts a fresh wait at the new speed, so the change is felt at once. One mid-twinkle
  // finishes at its own pace.
  restartWait() {
    if (this.idle()) {
      this.launch(nextDelayFrames());
      return;
    }
    const playedMs = this.animation.currentTime;
    const stillWaiting = playedMs !== null && playedMs < this.waitMs;
    if (stillWaiting) {
      this.launch(nextDelayFrames());
    }
  }
}

// One flying star of the warp zone: a dot that sets off near the centre of the window
// and accelerates out past its edge on a random heading, then sets off again on another.
// It keeps its size and tint for life, so a flight restyles, lays out and paints nothing.
class WarpStar extends AnimatedStar {
  constructor(layer, tuning) {
    super(layer, WARP_STAR_CLASS, tuning);
    this.paintDot(WARP_STAR_MIN_SIZE, WARP_STAR_SIZE_VARIANCE);
  }

  // Flies once, joined startFraction (0-1) of the way in: the first flights of a start
  // are spread along their paths, so the field is filled at once instead of every star
  // setting off from the centre together.
  launch(startFraction) {
    const tuning = this.tuning;
    if (tuning.warpFrames === 0) {
      this.stop();
      return;
    }
    // the flight's path: out along a random heading, from near the centre to past the
    // field's corner (edgeRadius, kept to the field by fitToField())
    const heading = Math.random() * 2 * Math.PI;
    const headingX = Math.cos(heading);
    const headingY = Math.sin(heading);
    const edgeRadius = tuning.edgeRadius;
    const startShare = (Math.random() * WARP_START_SHARE_SPREAD) + WARP_START_SHARE_MIN;
    const startRadius = edgeRadius * startShare;
    const startX = headingX * startRadius;
    const startY = headingY * startRadius;
    const endX = headingX * edgeRadius;
    const endY = headingY * edgeRadius;
    const peak = (Math.random() * WARP_PEAK_SPREAD) + WARP_PEAK_MIN;
    // the flight's own length, spread around the slider's base length
    const shortestShare = 1 - (WARP_LENGTH_SPREAD / 2);
    const lengthShare = (Math.random() * WARP_LENGTH_SPREAD) + shortestShare;
    const frames = tuning.warpFrames * lengthShare;
    const durationMs = frames * MS_PER_FRAME;
    // The rest that ends the flight on a beat, counted from where the flight is
    // joined: the run begins that far back, so the part skipped comes off the rest
    // first.
    const nowMs = timelineNowMs();
    const skippedMs = startFraction * durationMs;
    const flightLeftMs = durationMs - skippedMs;
    const restMs = restToBeat(nowMs, flightLeftMs);
    const wholeMs = restMs + durationMs;
    const restShare = restMs / wholeMs;
    const flightShare = durationMs / wholeMs;
    const [resting, settingOff, fadedIn, arrived] = WARP_KEYFRAMES;
    const startTransform = `translate(${startX}px, ${startY}px) scale(${WARP_START_SCALE})`;
    resting.transform = startTransform;
    settingOff.transform = startTransform;
    settingOff.offset = restShare;
    fadedIn.opacity = peak;
    fadedIn.offset = restShare + (flightShare * WARP_FADE_IN_SHARE);
    arrived.transform = `translate(${endX}px, ${endY}px) scale(${WARP_END_SCALE})`;
    arrived.opacity = peak;
    LAUNCH_TIMING.duration = wholeMs;
    this.run(WARP_KEYFRAMES, LAUNCH_TIMING, nowMs - skippedMs);
  }

  // the flight ended: the next one sets off from the centre
  relaunch() {
    this.launch(0);
  }
}

export default class AnimatedBackground {

  // level is the user's setting, the stars slider's 0-255: 0 leaves the field on screen
  // with nothing moving.
  constructor(fieldId, level) {
    this.twinkleLevel = TW_LEVEL_OFF;
    // What the level and the window set for the stars, read by each at its launch: the
    // twinkle speed factor and size range, the flying stars' base flight length in frames
    // (0 outside the warp zone) and how far from the field's centre a flight ends, in px.
    this.tuning = {
      speed: 1,
      minSize: TW_STAR_MIN_SIZE,
      sizeSpread: TW_STAR_SIZE_VARIANCE,
      warpFrames: 0,
      edgeRadius: 0
    };
    this.applyLevel(level);
    this.field = document.getElementById(fieldId);
    this.twinkleStars = [];
    this.warpStars = [];
    // the still field's tiles, on a layer of their own under the stars so the warp zone
    // can fade them away without touching the moving stars
    this.tileLayer = makeElement('div');
    this.tileLayer.id = BG_TILES_ID;
    this.field.appendChild(this.tileLayer);
    // The stars' layers, inside the field, which clips them to the window so they can
    // never widen the page. The flying stars' layer is made with the first of them.
    this.twinkleLayer = new StarLayer(this.field, TW_LAYER_ID);
    this.warpLayer = null;
    this.running = false;
    // the tiles on the field, [{ url, width, height }], and the pixel ratio they were
    // drawn at
    this.fieldTiles = [];
    this.fieldRatio = 0;
    // Where each row of each tile starts, as a share of the tile's width: one list per
    // tile, a row's share picked once, so a resize leaves the sky as it was.
    this.rowStarts = BG_TILE_SIZES.map(() => []);
    // counts the field's draws, so one overtaken by a newer draw or destroy() is dropped
    this.fieldDrawCount = 0;
    // the field's size the stars were last fitted to, in CSS px
    this.fieldWidth = 0;
    this.fieldHeight = 0;
    // whether the field's size is changing, and the timer that waits for it to settle
    this.resizing = false;
    this.resizeTimer = 0;
    // The stylesheet sizes the field to the window, so its own size is watched and not the
    // window's resize event. See www/CLAUDE.md, *Stars*.
    this.fieldObserver = new ResizeObserver(() => this.onFieldResize());
  }

  // draws the field and, at a level above 0, starts the stars
  activate() {
    this.fitToField();
    this.fieldObserver.observe(this.field);
    if (this.twinkleLevel !== TW_LEVEL_OFF) {
      this.startStars(TW_STAR_FIRST_DELAY_FRAMES);
    }
  }

  // Keeps the level, its twinkle speed factor and size range (capped at the twinkle
  // zone's top, for a twinkle finishing in the warp zone) and the warp zone's flight
  // length; an unreadable level counts as off.
  applyLevel(level) {
    const tuning = this.tuning;
    const levelNumber = Number(level);
    if (!Number.isFinite(levelNumber) || levelNumber <= TW_LEVEL_OFF) {
      this.twinkleLevel = TW_LEVEL_OFF;
      tuning.warpFrames = 0;
      return;
    }
    this.twinkleLevel = levelNumber;
    tuning.speed = twinkleSpeedFactor(levelNumber);
    const growFraction = twinkleGrowFraction(levelNumber);
    const sizeGrowth = (TW_SIZE_GROW_REACH - 1) * growFraction;
    const spreadGrowth = (TW_SPREAD_GROW_REACH - 1) * growFraction;
    tuning.minSize = TW_STAR_MIN_SIZE * (1 + sizeGrowth);
    tuning.sizeSpread = TW_STAR_SIZE_VARIANCE * (1 + spreadGrowth);
    const warpFraction = warpSpeedFraction(levelNumber);
    if (warpFraction === 0) {
      tuning.warpFrames = 0;
    } else {
      const framesRange = WARP_SLOWEST_FRAMES - WARP_FASTEST_FRAMES;
      tuning.warpFrames = WARP_SLOWEST_FRAMES - (framesRange * warpFraction);
    }
  }

  // The user's setting, the main menu's stars slider. Each kind of star is set off where
  // its zone allows it, so a drag is felt at once and crossing the middle swaps the
  // twinkling and the flights.
  setLevel(level) {
    this.applyLevel(level);
    if (this.twinkleLevel === TW_LEVEL_OFF) {
      this.pause();
      return;
    }
    if (this.running) {
      this.twinkleStars.forEach(star => star.restartWait());
      this.syncFlights();
      this.syncField();
    } else {
      this.resume();
    }
  }

  // Fades the still field's tiles away while the flying stars run, and back in
  // otherwise: in the warp zone every star on screen moves, and a paused page keeps
  // its still sky. The stylesheet's transition turns the change into a fade.
  syncField() {
    let fieldOpacity = '1';
    if (this.running && this.tuning.warpFrames !== 0) {
      fieldOpacity = '0';
    }
    this.tileLayer.style.opacity = fieldOpacity;
  }

  // The field's size changed: fades the field out (stars.css) and waits for the size to
  // settle. The observer's first report, of the size the stars already fit, is dropped.
  onFieldResize() {
    const sameWidth = this.field.clientWidth === this.fieldWidth;
    const sameHeight = this.field.clientHeight === this.fieldHeight;
    if (sameWidth && sameHeight && !this.resizing) {
      return;
    }
    if (!this.resizing) {
      this.resizing = true;
      this.field.classList.add(FIELD_RESIZING_CLASS);
    }
    clearTimeout(this.resizeTimer);
    this.resizeTimer = setTimeout(() => this.endResize(), RESIZE_SETTLE_MS);
  }

  // The field's size has settled, with the field faded out: fits the stars to it and
  // fades the field back in. A flight is measured on the field at its launch, so every
  // flying star is launched again, spread along its path.
  endResize() {
    this.resizing = false;
    this.warpStars.forEach(star => star.stop());
    this.fitToField();
    if (this.running) {
      const newStars = this.fitTwinkleStars();
      newStars.forEach(star => star.launch(nextDelayFrames()));
      this.syncFlights();
    }
    this.field.classList.remove(FIELD_RESIZING_CLASS);
  }

  // Stops the twinkling and the flights, bringing the still field back on screen. With
  // every star at rest, the stars' layers leave the page by themselves.
  pause() {
    this.running = false;
    this.twinkleStars.forEach(star => star.stop());
    this.warpStars.forEach(star => star.stop());
    this.syncField();
  }

  // restarts the stars unless the user has them off or they are already running
  resume() {
    if (this.twinkleLevel === TW_LEVEL_OFF || this.running) {
      return;
    }
    // fresh delays, so the stars do not all twinkle at once
    this.startStars(0);
  }

  // Launches both kinds of star, each refusing outside its own zone: twinkles after a
  // random wait (up to firstDelayFrames, or the usual wait between twinkles when that
  // is 0), flights spread along their paths.
  startStars(firstDelayFrames) {
    this.running = true;
    this.fitTwinkleStars();
    this.twinkleStars.forEach(star => {
      let delayFrames = nextDelayFrames();
      if (firstDelayFrames > 0) {
        delayFrames = Math.random() * firstDelayFrames;
      }
      star.launch(delayFrames);
    });
    this.syncFlights();
    this.syncField();
  }

  // Keeps as many twinkling stars as the field's size asks for (twinkleStarCount()), taking
  // the ones over off the page. Answers the stars it made, for the caller to set off.
  fitTwinkleStars() {
    const starCount = twinkleStarCount(this.fieldWidth, this.fieldHeight);
    while (this.twinkleStars.length > starCount) {
      const surplusStar = this.twinkleStars.pop();
      surplusStar.remove();
    }
    const newStars = [];
    while (this.twinkleStars.length < starCount) {
      const star = new TwinkleStar(this.twinkleLayer, this.tuning);
      this.twinkleStars.push(star);
      newStars.push(star);
    }
    return newStars;
  }

  // Keeps enough flying stars for the field as it is now and sends off every one that
  // is between flights, each a random way along its path so the field is filled at once.
  // Outside the warp zone it does nothing, so a page that never enters it makes none.
  syncFlights() {
    if (this.tuning.warpFrames === 0) {
      return;
    }
    if (this.warpLayer === null) {
      this.warpLayer = new StarLayer(this.field, WARP_LAYER_ID);
    }
    const flightCount = warpStarCount(this.fieldWidth, this.fieldHeight);
    while (this.warpStars.length < flightCount) {
      this.warpStars.push(new WarpStar(this.warpLayer, this.tuning));
    }
    this.warpStars.forEach(star => {
      if (star.idle()) {
        star.launch(Math.random());
      }
    });
  }

  // ends the instance, dropping a draw still under way
  destroy() {
    this.fieldObserver.disconnect();
    clearTimeout(this.resizeTimer);
    this.pause();
    this.fieldDrawCount += 1;
    revokeTiles(this.fieldTiles);
    this.fieldTiles = [];
  }

  // Measures the field and the flights' reach on it, from its centre to past its corner,
  // where a flight ends, and lays the tiles' rows down its height. Draws the tiles again
  // only when the pixel ratio changed (a zoom, or a move to another screen).
  fitToField() {
    this.fieldWidth = this.field.clientWidth;
    this.fieldHeight = this.field.clientHeight;
    const centreX = this.fieldWidth / 2;
    const centreY = this.fieldHeight / 2;
    this.tuning.edgeRadius = Math.hypot(centreX, centreY) + WARP_END_MARGIN_PX;
    this.layFieldRows();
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
      const tileArea = tileSize.width * tileSize.height;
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
    const oldTiles = this.fieldTiles;
    this.fieldTiles = drawnTiles;
    this.layFieldRows();
    revokeTiles(oldTiles);
  }

  // Lays each tile over the field in rows down its height, a row being the tile repeated
  // sideways from a start of its own (rowStarts). See www/CLAUDE.md, *Stars*.
  layFieldRows() {
    const images = [];
    const sizes = [];
    const positions = [];
    this.fieldTiles.forEach((tile, tileIndex) => {
      const rowStarts = this.rowStarts[tileIndex];
      const rowCount = Math.ceil(this.fieldHeight / tile.height);
      for (let row = 0; row < rowCount; row++) {
        if (rowStarts.length <= row) {
          rowStarts.push(Math.random());
        }
        // a whole number of the tile's own pixels, so a shifted row stays as sharp
        const startPixels = Math.round(rowStarts[row] * tile.width * this.fieldRatio);
        const startX = startPixels / this.fieldRatio;
        const rowY = row * tile.height;
        images.push(`url("${tile.url}")`);
        sizes.push(`${tile.width}px ${tile.height}px`);
        positions.push(`-${startX}px ${rowY}px`);
      }
    });
    const style = this.tileLayer.style;
    style.backgroundImage = images.join(', ');
    style.backgroundSize = sizes.join(', ');
    style.backgroundPosition = positions.join(', ');
  }
}
