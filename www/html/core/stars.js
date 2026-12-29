// Automate - animated stars background.
// new AnimatedBackground('star-field', level) then .activate(). pause() stops the
// stars (the slider's 0) and resume() starts them again; the page's activity timeout
// leaves them alone. setLevel() is the main menu's stars slider (0-255): at 0
// nothing moves, up to the middle of the range the twinkling builds, and past the middle
// the twinkling gives way to every star streaming outward from the centre of the window,
// the starfield screensaver's picture, faster up to full. destroy() ends it.
// The still field is two square tiles of stars, each drawn once into a PNG and
// repeated over the page as a background; their sides share no factor, so the pattern
// does not visibly repeat, and a resize draws nothing. In the warp zone the field fades
// away, so every star on screen is a moving one. Over it a few stars twinkle, or
// in the warp zone a second set flies outward: each is a small glowing dot moved by one
// compositor animation at a time (a flicker of opacity, or a flight of transform), so
// nothing here runs per frame and the stars stay smooth while the page is busy. No
// canvas stays on the page, so nothing can come back blank after a lost GPU context, a
// hidden tab or a page the browser loaded ahead of time.
// What a star's next run costs the page is kept as small as the picture allows: a star
// keeps one Animation for life and plays it again with new keyframes, which are filled
// into one shared set (the engine copies them), so a launch allocates nothing; a flying
// star keeps its size and tint, so its launch changes no style and the page lays out,
// paints and rasters nothing for it; and each kind of star sits in a layer of its own
// that is rendered only while one of its stars is mid-run.
// The end of a run wakes the page, which then looks over every running animation, so
// ends scattered through time would keep the page awake on every frame. Every run is
// therefore timed to end on a shared beat (LAUNCH_BEAT_MS): a flying star first rests
// unseen at its start point for a part of a beat, and a twinkling star's wait moves by
// a part of one. The page then wakes once a beat for all of them.

import { makeElement } from './utils.js';
import { logError } from './error.js';

const BG_STAR_DENSITY = 2300; // one star per this many pixels, over both tiles together
const BG_STAR_SIZE = 1.8;
// The tiles' sides in CSS pixels. Both are prime, so the two patterns line up again only
// every 509 × 383 px.
const BG_TILE_SIZES = [509, 383];
const MAX_PIXEL_RATIO = 1.5;
// the layer holding the tiles, faded away while the flying stars run (its transition is
// in the stylesheet)
const BG_TILES_ID = 'star-field-tiles';

// How many stars can be mid-twinkle at once. With the waits between twinkles, about
// half are visible at any moment, so the effect stays subtle. The warp zone's flying
// stars count these in too, see warpStarCount().
const MAX_STARS = 24;
const TW_STAR_CLASS = 'twinkle-star';
const TW_LAYER_ID = 'twinkle-star-layer';
// a twinkling star's dot, sized like the field's stars so it reads as one of them
const TW_STAR_MIN_SIZE = 1.3;
const TW_STAR_SIZE_VARIANCE = 1.2;
// the brightness a twinkle rises to: most stay faint, a few flare near full
const TW_STAR_MIN_PEAK = 0.35;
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
// The stars slider's range, in two zones split at its middle. The twinkle zone, 0 to
// TW_LEVEL_HALF: 0 is no twinkling, and above it the level sets the twinkle speed on a
// logarithmic scale, 1x at the zone's own middle (the timings above as written) up to
// TW_SPEED_REACH times as fast at the zone's top, and as slow again at its bottom.
// Through the zone's upper half the stars also grow, to TW_SIZE_GROW_REACH times the
// smallest dot and TW_SPREAD_GROW_REACH times the random spread above it, so full
// twinkling is bigger and varies more in size. The warp zone, past the middle: every
// star moves, the twinkling giving way to the flying stars below; a twinkle still
// running when the slider crosses over only finishes, at the zone top's pace and size.
const TW_LEVEL_OFF = 0;
const TW_LEVEL_MAX = 255;
// the slider's middle, the twinkle zone's top: the default level sits exactly here, at
// full twinkling with the flying stars still off
const TW_LEVEL_HALF = 128;
const TW_SPEED_REACH = 6;
const TW_SIZE_GROW_REACH = 1.5;
const TW_SPREAD_GROW_REACH = 3;

// The warp zone's flying stars, the starfield screensaver's picture: dots that set off
// near the centre of the window and accelerate out past its edge, each flight one
// compositor transform animation. The zone runs a flight's base length from
// WARP_SLOWEST_FRAMES just past the slider's middle down to WARP_FASTEST_FRAMES at
// full, and each flight's own length is spread around the base by WARP_LENGTH_SPREAD.
// How many fly is worked out by warpStarCount(), at most this many: a very large
// window stays within what the compositor moves smoothly.
const WARP_MOST_STARS = 750;
const WARP_STAR_CLASS = 'warp-star';
const WARP_LAYER_ID = 'warp-star-layer';
const WARP_STAR_MIN_SIZE = 1.2;
const WARP_STAR_SIZE_VARIANCE = 1.6;
const WARP_SLOWEST_FRAMES = 1200;
const WARP_FASTEST_FRAMES = 230;
const WARP_LENGTH_SPREAD = 0.5;
// where a flight begins, as a share of the edge distance, and how far past the window's
// corner it ends, so a star has fully left the screen before it starts again
const WARP_START_SHARE_MIN = 0.05;
const WARP_START_SHARE_SPREAD = 0.35;
const WARP_END_MARGIN_PX = 40;
// a star's scale setting off and arriving, growing as a star passing the viewer does
const WARP_START_SCALE = 0.4;
const WARP_END_SCALE = 2.2;
// a flight's brightness, faint to full, faded in over the flight's first share
const WARP_PEAK_MIN = 0.5;
const WARP_PEAK_SPREAD = 0.5;
const WARP_FADE_IN_SHARE = 0.25;
// how long after the last resize event the flights are refitted to the new window
const WARP_REFIT_DELAY_MS = 250;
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
// flight then rests longer before it sets off (half a beat on average), and fewer stars
// are in flight at once.
const LAUNCH_BEAT_MS = 250;

// the pixel ratio the field's tiles are drawn at
function canvasPixelRatio() {
  return Math.min(window.devicePixelRatio || 1, MAX_PIXEL_RATIO);
}

// A slider level above 0 as a twinkle speed factor, every length and wait divided by
// it. The level is capped at the twinkle zone's top, the pace a twinkle finishing in
// the warp zone keeps: twinkleSpeedFactor(64) is about 1, and twinkleSpeedFactor(128)
// and everything above it TW_SPEED_REACH.
function twinkleSpeedFactor(level) {
  const zoneMiddle = TW_LEVEL_HALF / 2;
  const cappedLevel = Math.min(level, TW_LEVEL_HALF);
  const fromMiddle = (cappedLevel - zoneMiddle) / zoneMiddle;
  return TW_SPEED_REACH ** fromMiddle;
}

// How far into the twinkle zone's upper half a level is, 0 at or below the zone's
// middle up to 1 from the zone's top on: the fraction of the stars' size growth.
// twinkleGrowFraction(64) is about 0, and twinkleGrowFraction(128) and everything
// above it 1.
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

// How many stars the warp zone flies: the twinkling stars it takes over from, plus
// roughly the still field's stars on the window (its density over both tiles), which
// the zone fades away, so the sky stays about as full when every star moves. Capped at
// WARP_MOST_STARS. warpStarCount() on a 1280 × 800 window is 24 + 445.
function warpStarCount() {
  const windowArea = window.innerWidth * window.innerHeight;
  const fieldStars = Math.round(windowArea / BG_STAR_DENSITY);
  const allStars = MAX_STARS + fieldStars;
  return Math.min(allStars, WARP_MOST_STARS);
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
// With a beat of 250, waitToBeat(1000, 400, 900) is 350, as 1000 + 350 + 900 is 2250.
function waitToBeat(nowMs, waitMs, lengthMs) {
  const longerByMs = restToBeat(nowMs, waitMs + lengthMs);
  const shorterByMs = LAUNCH_BEAT_MS - longerByMs;
  const shorterWaitMs = waitMs - shorterByMs;
  if (longerByMs <= shorterByMs || shorterWaitMs < 0) {
    return waitMs + longerByMs;
  }
  return shorterWaitMs;
}

// The keyframes and timing a launch hands the engine. The engine copies them as it takes
// them, so every launch of every star fills in the same few objects again and none is
// made per launch.
// A flight's four keyframes: resting unseen at its start point, setting off, faded in,
// arrived. The flight itself runs from the second to the last.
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
// same keyframe objects: TW_KEYFRAME_SETS[3] is a twinkle of 3 flickers, the unseen
// keyframe its wait begins at, the unseen one the twinkle begins at, 6 flicker keyframes
// and its unseen last one.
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

// One twinkle's brightness over time, as opacity keyframes: a rise to a random peak
// and back down (the sine envelope), with each flicker's random dip cut into it, and
// both ends unseen. Eased per keyframe, so the flickers swing smoothly. Below the
// written pace (speed under 1) the flicker eases off with the speed, in how many
// swings a twinkle has and how deep they dip, so a slow sky swells and fades gently
// instead of blinking. However many swings are picked, each must run at least
// TW_FLICKER_MIN_FRAMES of the twinkle's `frames` (shortened in step with the
// speed), so a short twinkle carries fewer flickers rather than quicker ones and no
// star flickers faster than the set rate. Answers one of the shared TW_KEYFRAME_SETS
// with its brightnesses filled in, for timeTwinkleKeyframes() to place in time:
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
// A twinkle of 1 flicker with waitMs 100 and lengthMs 300 gets the offsets
// 0, 0.25, 0.5, 0.75, 1.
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

// One kind of star's layer inside the field. It is rendered only while one of its
// stars is mid-run: with none (the other zone's stars, a pause) it is display: none,
// so stars between runs take no layout or paint and keep no layer. Its stars report
// their runs with starBegan() and starEnded().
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
// animation kept for life and played again for each run, and the slider's tuning (the
// object AnimatedBackground keeps up to date, see applyLevel()) read afresh at each
// launch, so the slider steers every next run. A run is started at a time on the
// page's timeline that its star gives, which is what lets it end exactly on a beat. A star is live from its launch until it
// is stopped or refuses its next launch. The star is its animation's own finish
// listener (handleEvent), so chaining the runs makes no function per star or per run.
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

  // Starts the star's next run from the shared keyframes and timing, as begun at
  // startMs on the page's timeline: the time now, or an earlier one for a run joined
  // part of the way in. The first run makes the star's animation; every later one plays
  // it again from the start with the new keyframes and timing. play() is what rewinds
  // it, and only from its end or from idle, so a run cut short is cancelled first, and
  // the timing is changed after the rewind: a longer length given to an animation
  // resting at its end would resume it from there.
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
}

// One twinkling star: a dot that waits unseen at a random place, brightens out of the
// field there, flickers and fades back to nothing, then does so again somewhere else.
// The wait is the first part of the twinkle's own animation, and its stylesheet keeps
// the dot unseen with no animation, so only the twinkle ever shows it.
// launch(delayFrames) starts a twinkle and stop() ends it.
class TwinkleStar extends AnimatedStar {
  constructor(layer, tuning) {
    super(layer, TW_STAR_CLASS, tuning);
    // the wait the running twinkle began with, in ms, for restartWait()
    this.waitMs = 0;
  }

  // Moves the star to a new random place, size and tint, the size drawn from the
  // tuning's range, grown through the twinkle zone's upper half. The place is a
  // percentage of the layer, so a resize keeps every star on the window without moving
  // it by hand.
  place() {
    this.paintDot(this.tuning.minSize, this.tuning.sizeSpread);
    const left = Math.random() * 100;
    const top = Math.random() * 100;
    const style = this.element.style;
    style.left = `${left}%`;
    style.top = `${top}%`;
  }

  // Twinkles once at a new random place after about delayFrames, unseen until then and
  // after. In the warp zone (warpFrames set) it refuses, which ends the chain, so every
  // star there is a flying one; restartWait() starts it again once the slider is back
  // in the twinkle zone. The wait shrinks by the whole speed factor but the twinkle's
  // length only by its square root, so a higher level quickens each twinkle and also
  // lights more stars at once, instead of only playing the same picture faster. The
  // wait then moves to the nearest one that ends the twinkle on a beat.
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

  // The slider moved: a star with no twinkle (the warp zone ended its chain) sets off
  // again, and one still in its wait starts a fresh wait at the new speed, so the
  // change is felt at once; one mid-twinkle finishes at its own pace and follows at its
  // next launch.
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
// and accelerates out past its edge on a random heading, growing as a star passing the
// viewer does, then sets off again on another heading. Its stylesheet pins the dot on
// the window's centre, and the flight is one transform animation away from it. The dot
// is given its random size and tint once, when the star is made: every flight changes
// only the animation, so the page restyles, lays out, paints and rasters nothing for it.
// Before it sets off the star rests unseen at its start point for a part of a beat,
// as long as makes the flight end on one; the rest is the first part of the flight's
// own animation.
// launch() starts a flight; while the slider is out of the warp zone (no warpFrames) it
// refuses one, which ends the chain, and syncFlights() starts it again.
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
    // window's corner (edgeRadius, kept to the window by fitToWindow())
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
    // twinkle speed factor and size range, the flying stars' base flight length in
    // frames (0 outside the warp zone), and how far from the window's centre a flight
    // ends, in px.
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
    // the tiles on the field, [{ url, size }], and the pixel ratio they were drawn at
    this.fieldTiles = [];
    this.fieldRatio = 0;
    // counts the field's draws, so one overtaken by a newer draw or destroy() is dropped
    this.fieldDrawCount = 0;
    // a burst of resize events is folded into the next frame
    this.resizePending = false;
    // the timer that refits the flights once a resize has settled
    this.flightRefitTimer = 0;
    this.onResize = this.onResize.bind(this);
  }

  // draws the field and, at a level above 0, starts the stars
  activate() {
    window.addEventListener('resize', this.onResize);
    this.fitToWindow();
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

  // The user's setting, the main menu's stars slider. Each kind of star is set off
  // where its zone allows it, so dragging the slider is felt at once and crossing the
  // middle swaps the twinkling and the flights; a twinkle or flight under way finishes
  // at its own pace.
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

  // Folds a burst of resize events into one fit, and refits the flying stars once the
  // resizing has settled, so a window being dragged is not relaunching them every frame.
  onResize() {
    clearTimeout(this.flightRefitTimer);
    this.flightRefitTimer = setTimeout(() => this.refitFlights(), WARP_REFIT_DELAY_MS);
    if (this.resizePending) {
      return;
    }
    this.resizePending = true;
    requestAnimationFrame(() => {
      this.resizePending = false;
      this.fitToWindow();
    });
  }

  // Realigns the flying stars after a resize. Each flight is measured on the window at
  // its launch, so the ones under way still head for the old window's centre and
  // edges: every flight is relaunched on the new window, spread along its path, and
  // syncFlights() adds the stars a grown window needs. Only the flights need this: the
  // twinkling stars sit at percentages of the layer and move with it.
  refitFlights() {
    if (!this.running || this.tuning.warpFrames === 0) {
      return;
    }
    this.warpStars.forEach(star => star.stop());
    this.syncFlights();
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
    while (this.twinkleStars.length < MAX_STARS) {
      this.twinkleStars.push(new TwinkleStar(this.twinkleLayer, this.tuning));
    }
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

  // Keeps enough flying stars for the window as it is now (a window grown since only
  // adds) and sends off every one that is between flights, each a random way along its
  // path so the field is filled at once. Outside the warp zone it leaves the set as it
  // is: a flight still under way refuses its next launch and the stars sit idle until
  // the slider returns, and a page that never enters the zone makes none at all, nor
  // their layer.
  syncFlights() {
    if (this.tuning.warpFrames === 0) {
      return;
    }
    if (this.warpLayer === null) {
      this.warpLayer = new StarLayer(this.field, WARP_LAYER_ID);
    }
    const flightCount = warpStarCount();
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
    window.removeEventListener('resize', this.onResize);
    clearTimeout(this.flightRefitTimer);
    this.pause();
    this.fieldDrawCount += 1;
    revokeTiles(this.fieldTiles);
    this.fieldTiles = [];
  }

  // Sizes the field to the window, measures the flights' reach on it (the distance from
  // the window's centre to past its corner, where a flight ends), and draws the field's
  // tiles again only when the pixel ratio changed (a zoom, or a move to another screen).
  fitToWindow() {
    const windowWidth = window.innerWidth;
    const windowHeight = window.innerHeight;
    this.field.style.width = `${windowWidth}px`;
    this.field.style.height = `${windowHeight}px`;
    const centreX = windowWidth / 2;
    const centreY = windowHeight / 2;
    this.tuning.edgeRadius = Math.hypot(centreX, centreY) + WARP_END_MARGIN_PX;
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
    this.tileLayer.style.backgroundImage = images.join(', ');
    this.tileLayer.style.backgroundSize = sizes.join(', ');
    revokeTiles(this.fieldTiles);
    this.fieldTiles = drawnTiles;
  }
}
