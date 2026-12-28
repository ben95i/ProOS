// Automate - camera window: plays the API's relayed fragmented MP4 (nodeapi/camstream.js)
// through Media Source Extensions, with no transcoding. The first frame shows as a still
// while it loads; the camera's rotation is a CSS transform; the stream stops while the tab
// is hidden, and only a few seconds of video are held.
//
// Video arrives a frame at a time but unevenly over Wi-Fi, so playback sits TARGET_DELAY_S
// behind the newest frame. It (re)starts as soon as that cushion is in, checked on every
// append, corrects drift by playing a few percent off speed on an averaged lag, and seeks
// only when far behind.
//
// Until the video first plays, a black cover hides it, as iPhone Safari in Low Power Mode
// draws its own play button there, under the status. Where the browser refuses to play
// without a tap, the status asks for one and a tap on the picture starts it.
//
// new CameraView(name) then .open() / .close() / .toggleFullscreen().

import { apiURL } from '../core/utils.js';

export default class CameraView {

  static STREAM_PATH = 'api/camera';

  static POPUP_ID = 'cam-popup';
  static STAGE_ID = 'cam-stage';
  static VIDEO_ID = 'cam-video';
  static STATUS_ID = 'cam-status';

  // on the stage for a quarter turn, which swaps the video's width and height
  static QUARTER_CLASS = 'cam-stage--quarter';
  // on the stage from a reset of the video until it first plays: covers Safari's play button
  static COVER_CLASS = 'cam-stage--cover';
  // the popup filling the window where there is no Fullscreen API (iPhone Safari)
  static MAXIMIZED_CLASS = 'cam-popup--max';

  static STATUS_LOADING = 'Loading...';
  static STATUS_RECONNECTING = 'Reconnecting...';
  static STATUS_TAP_TO_PLAY = 'Tap to play';
  static STATUS_UNSUPPORTED = 'This browser cannot play the camera stream';

  static RETRY_MS = 3000;
  static TICK_MS = 500;
  // How far behind the newest frame playback sits, and the video it waits for before
  // playing: higher for a poor connection.
  static TARGET_DELAY_S = 1;
  static DELAY_TOLERANCE_S = 0.5;  // averaged drift allowed before the speed changes
  static LAG_SMOOTHING = 0.1;      // weight of each new reading in the average
  static CATCH_UP_RATE = 1.05;
  static SLOW_DOWN_RATE = 0.95;
  static NORMAL_RATE = 1;
  static MAX_LAG_S = 10;           // further behind than this: seek forward
  static KEEP_BUFFER_S = 4;        // video kept behind the playhead
  static TRIM_STEP_S = 4;          // trim once this much more has built up
  static MAX_QUEUE_BYTES = 4 * 1024 * 1024; // unplayed data before giving up

  // clear space above and below the popup; matches .popup-win's bottom: 10px
  static VIEWPORT_MARGIN_PX = 10;
  static MIN_STAGE_HEIGHT_PX = 120;

  // the frame's shape, before any turn, until the first frame says otherwise; before the
  // stream answers, camera.css shows the turned picture's shape (9 / 16)
  static DEFAULT_WIDTH = 16;
  static DEFAULT_HEIGHT = 9;

  static DEGREES_PER_TURN = 360;
  static DEGREES_PER_QUARTER = 90;

  // set up by open()
  constructor(cameraName) {
    this.cameraName = cameraName;
    this.isOpen = false;
    // bumped as a stream starts or stops, so anything from a stopped stream is ignored
    this.session = 0;
    this.abortController = null;
    this.mediaSource = null;
    this.sourceBuffer = null;
    this.objectURL = null;
    this.queue = [];
    this.queuedBytes = 0;
    this.hasStarted = false;
    this.isBuffering = false;  // paused until the cushion has filled
    this.needsTap = false;     // the browser refused to play until the user taps
    this.averageLag = null;
    this.rotation = 0;
    this.retryTimer = null;
    this.tickTimer = null;
    this.onVisibility = () => this.visibilityChanged();
    this.onMetadata = () => this.fitToVideo();
    this.onPlaying = () => this.startedPlaying();
    this.onViewportResize = () => this.fitToViewport();
    this.onWaiting = () => this.ranDry();
    this.onStageClick = () => this.stageTapped();
  }

  // the popup element
  popup() {
    return document.getElementById(CameraView.POPUP_ID);
  }

  // the picture's box
  stage() {
    return document.getElementById(CameraView.STAGE_ID);
  }

  // the video element
  video() {
    return document.getElementById(CameraView.VIDEO_ID);
  }

  // sets the status line
  setStatus(text) {
    const status = document.getElementById(CameraView.STATUS_ID);
    if (status) {
      status.textContent = text;
    }
  }

  // the API's stream URL for this camera
  streamURL() {
    const name = encodeURIComponent(this.cameraName);
    return apiURL(`${CameraView.STREAM_PATH}/${name}`);
  }

  //// the window ////

  // shows the popup and starts the stream
  open() {
    const popup = this.popup();
    const video = this.video();
    if (this.isOpen || !popup || !video) {
      return;
    }
    this.isOpen = true;
    popup.style.display = 'block';
    this.fitToViewport();
    window.addEventListener('resize', this.onViewportResize);
    if (window.visualViewport) {
      window.visualViewport.addEventListener('resize', this.onViewportResize);
    }
    video.muted = true; // autoplay is only allowed muted
    video.addEventListener('loadedmetadata', this.onMetadata);
    video.addEventListener('playing', this.onPlaying);
    video.addEventListener('waiting', this.onWaiting);
    this.stage().addEventListener('click', this.onStageClick);
    document.addEventListener('visibilitychange', this.onVisibility);
    this.start();
  }

  // stops the stream and hides the popup
  close() {
    if (!this.isOpen) {
      return;
    }
    this.isOpen = false;
    this.leaveFullscreen();
    this.stop();
    this.setStatus('');
    const video = this.video();
    if (video) {
      video.removeEventListener('loadedmetadata', this.onMetadata);
      video.removeEventListener('playing', this.onPlaying);
      video.removeEventListener('waiting', this.onWaiting);
    }
    const stage = this.stage();
    if (stage) {
      stage.removeEventListener('click', this.onStageClick);
    }
    document.removeEventListener('visibilitychange', this.onVisibility);
    window.removeEventListener('resize', this.onViewportResize);
    if (window.visualViewport) {
      window.visualViewport.removeEventListener('resize', this.onViewportResize);
    }
    const popup = this.popup();
    if (popup) {
      popup.style.display = 'none';
    }
  }

  // Nothing plays while the tab is hidden; the stream restarts, at live, on return.
  visibilityChanged() {
    if (!this.isOpen) {
      return;
    }
    if (document.hidden) {
      this.stop();
      return;
    }
    this.start();
  }

  //// the stream ////

  // opens the stream: fetch, codec check, MediaSource, then pump until it breaks
  async start() {
    this.stop();
    const session = ++this.session;
    this.setStatus(CameraView.STATUS_LOADING);
    // iPhone Safari only has ManagedMediaSource
    const MediaSourceType = window.ManagedMediaSource || window.MediaSource;
    if (!MediaSourceType) {
      this.setStatus(CameraView.STATUS_UNSUPPORTED);
      return;
    }
    this.abortController = new AbortController();
    try {
      const response = await fetch(this.streamURL(), {
        cache: 'no-store',
        signal: this.abortController.signal
      });
      if (session !== this.session) {
        return;
      }
      if (!response.ok || !response.body) {
        throw new Error(`status ${response.status}`);
      }
      const codec = response.headers.get('X-Camera-Codec');
      const mimeType = `video/mp4; codecs="${codec}"`;
      if (!codec || !MediaSourceType.isTypeSupported(mimeType)) {
        // retrying would get the same answer
        this.stop();
        this.setStatus(`${CameraView.STATUS_UNSUPPORTED} (${codec})`);
        return;
      }
      this.applyRotation(response.headers.get('X-Camera-Rotation'));
      await this.openMediaSource(MediaSourceType, mimeType, session);
      if (session !== this.session) {
        return;
      }
      this.tickTimer = setInterval(() => this.keepLive(), CameraView.TICK_MS);
      await this.pump(response.body.getReader(), session);
    } catch (err) {
      if (session === this.session) {
        this.retryLater(err);
      }
    }
  }

  // Tears the stream down completely, so a closed window holds no memory.
  stop() {
    this.session += 1;
    clearTimeout(this.retryTimer);
    this.retryTimer = null;
    clearInterval(this.tickTimer);
    this.tickTimer = null;
    if (this.abortController) {
      this.abortController.abort();
      this.abortController = null;
    }
    this.queue = [];
    this.queuedBytes = 0;
    this.hasStarted = false;
    this.isBuffering = false;
    this.needsTap = false;
    this.averageLag = null;
    if (this.mediaSource && this.mediaSource.readyState === 'open') {
      try {
        this.mediaSource.endOfStream();
      } catch (err) {
        // a buffer still updating refuses; the source goes with the video
      }
    }
    this.mediaSource = null;
    this.sourceBuffer = null;
    const video = this.video();
    if (video) {
      video.pause();
      video.removeAttribute('src');
      video.load();
    }
    // the reset video has not played, so Safari may draw its play button again
    const stage = this.stage();
    if (stage) {
      stage.classList.add(CameraView.COVER_CLASS);
    }
    if (this.objectURL) {
      URL.revokeObjectURL(this.objectURL);
      this.objectURL = null;
    }
  }

  // The stream broke or ended: starts again shortly while the window is open.
  retryLater(err) {
    const reason = (err && err.message) ? err.message : 'stream stopped';
    console.log(`[CameraView] ${this.cameraName}: ${reason}, reconnecting`);
    this.stop();
    if (!this.isOpen || document.hidden) {
      return;
    }
    this.setStatus(CameraView.STATUS_RECONNECTING);
    this.retryTimer = setTimeout(() => this.start(), CameraView.RETRY_MS);
  }

  // creates the MediaSource and its SourceBuffer on the video
  openMediaSource(MediaSourceType, mimeType, session) {
    return new Promise((resolve, reject) => {
      const mediaSource = new MediaSourceType();
      this.mediaSource = mediaSource;
      mediaSource.addEventListener('sourceopen', () => {
        if (session !== this.session) {
          resolve();
          return;
        }
        try {
          const sourceBuffer = mediaSource.addSourceBuffer(mimeType);
          sourceBuffer.mode = 'segments'; // frames placed by their own timestamps
          sourceBuffer.addEventListener('updateend', () => this.bufferUpdated(session));
          this.sourceBuffer = sourceBuffer;
          resolve();
        } catch (err) {
          reject(err);
        }
      }, { once: true });
      const video = this.video();
      // ManagedMediaSource only plays with AirPlay off
      video.disableRemotePlayback = true;
      this.objectURL = URL.createObjectURL(mediaSource);
      video.src = this.objectURL;
    });
  }

  // Queues the response as it arrives; an ended response is a dropped stream too.
  async pump(reader, session) {
    for (;;) {
      const { value, done } = await reader.read();
      if (session !== this.session) {
        return;
      }
      if (done) {
        throw new Error('stream ended');
      }
      this.queue.push(value);
      this.queuedBytes += value.byteLength;
      if (this.queuedBytes > CameraView.MAX_QUEUE_BYTES) {
        throw new Error('decoder fell behind');
      }
      this.appendQueued();
    }
  }

  // Hands everything queued to the SourceBuffer in one append.
  appendQueued() {
    const sourceBuffer = this.sourceBuffer;
    if (!sourceBuffer || sourceBuffer.updating || this.queue.length === 0) {
      return;
    }
    let data = this.queue[0];
    if (this.queue.length > 1) {
      data = new Uint8Array(this.queuedBytes);
      let offset = 0;
      for (const chunk of this.queue) {
        data.set(chunk, offset);
        offset += chunk.byteLength;
      }
    }
    try {
      sourceBuffer.appendBuffer(data);
      this.queue = [];
      this.queuedBytes = 0;
    } catch (err) {
      if (err.name === 'QuotaExceededError') {
        // the browser's buffer is full: keeps the data, frees some, tries again
        this.queue = [data];
        this.trimBuffer(0);
        return;
      }
      this.retryLater(err);
    }
  }

  // After every append or trim: the first video goes up as a still while the cushion
  // fills, and playback starts the moment it is in; then trims what has been watched and
  // appends what came in.
  bufferUpdated(session) {
    if (session !== this.session || !this.sourceBuffer) {
      return;
    }
    if (!this.hasStarted && this.sourceBuffer.buffered.length > 0) {
      this.hasStarted = true;
      this.isBuffering = true;
      this.jumpToLive();
      // a paused video may not paint the frame it was moved to (Safari), so it is set
      // playing and startedPlaying() stops it once the frame is up
      this.playVideo();
    }
    if (this.isBuffering) {
      const live = this.liveLag();
      if (live) {
        this.playWhenCushioned(live.lag);
      }
    }
    if (this.trimBuffer(CameraView.KEEP_BUFFER_S)) {
      return; // its updateend comes back here
    }
    this.appendQueued();
  }

  // Drops video over keepSeconds behind the playhead; true when a remove started.
  trimBuffer(keepSeconds) {
    const sourceBuffer = this.sourceBuffer;
    const video = this.video();
    if (!sourceBuffer || sourceBuffer.updating || sourceBuffer.buffered.length === 0) {
      return false;
    }
    const oldestBuffered = sourceBuffer.buffered.start(0);
    const keepFrom = video.currentTime - keepSeconds;
    const trimThreshold = keepFrom - CameraView.TRIM_STEP_S;
    if (keepSeconds > 0 && oldestBuffered > trimThreshold) {
      return false;
    }
    if (keepFrom <= oldestBuffered) {
      return false;
    }
    sourceBuffer.remove(oldestBuffered, keepFrom);
    return true;
  }

  // Puts the playhead the target delay behind the newest frame, or as far back as there is.
  jumpToLive() {
    const sourceBuffer = this.sourceBuffer;
    const video = this.video();
    const lastRange = sourceBuffer.buffered.length - 1;
    const rangeStart = sourceBuffer.buffered.start(lastRange);
    const liveEdge = sourceBuffer.buffered.end(lastRange);
    const target = liveEdge - CameraView.TARGET_DELAY_S;
    video.currentTime = Math.max(rangeStart, target);
    this.averageLag = null;
    this.setPlaybackRate(CameraView.NORMAL_RATE);
  }

  // The video began to play, so the cover goes: while filling the cushion only to paint the
  // first frame, so it stops there; otherwise the real start, and the message goes.
  startedPlaying() {
    this.stage().classList.remove(CameraView.COVER_CLASS);
    if (this.isBuffering) {
      this.video().pause();
      return;
    }
    this.setStatus('');
  }

  // Playback caught up and stopped: pauses until the cushion is back, rather than
  // stuttering on every frame that trickles in.
  ranDry() {
    if (!this.hasStarted || this.isBuffering) {
      return;
    }
    this.isBuffering = true;
    this.video().pause();
  }

  // Every TICK_MS: starts playback once the cushion is in, then holds it near the target
  // with small speed changes. Seeks only when far behind, or stuck before a gap.
  keepLive() {
    const live = this.liveLag();
    if (!this.hasStarted || !live) {
      return;
    }
    if (live.lag > CameraView.MAX_LAG_S || live.isBeforeNewestRange) {
      this.jumpToLive();
      return;
    }
    if (this.isBuffering) {
      this.playWhenCushioned(live.lag);
      return;
    }
    const video = this.video();
    this.averageLag = this.smoothLag(live.lag);
    this.setPlaybackRate(this.rateForLag(this.averageLag, video.playbackRate));
    if (video.paused) {
      this.playVideo();
    }
  }

  // How far playback is behind the newest frame, in seconds, and whether it is before the
  // newest buffered range (stuck at a gap); null with nothing buffered.
  // e.g. { lag: 1.2, isBeforeNewestRange: false }
  liveLag() {
    const sourceBuffer = this.sourceBuffer;
    if (!sourceBuffer || sourceBuffer.buffered.length === 0) {
      return null;
    }
    const currentTime = this.video().currentTime;
    const lastRange = sourceBuffer.buffered.length - 1;
    const rangeStart = sourceBuffer.buffered.start(lastRange);
    const liveEdge = sourceBuffer.buffered.end(lastRange);
    const lag = liveEdge - currentTime;
    const isBeforeNewestRange = currentTime < rangeStart;
    return { lag, isBeforeNewestRange };
  }

  // While waiting for the cushion: (re)starts playback once lag seconds are in.
  playWhenCushioned(lag) {
    if (lag < CameraView.TARGET_DELAY_S) {
      return;
    }
    this.isBuffering = false;
    this.playVideo();
  }

  // Running average of the lag, as one reading swings with video landing a second at a time.
  smoothLag(lag) {
    if (this.averageLag === null) {
      return lag;
    }
    const change = lag - this.averageLag;
    return this.averageLag + change * CameraView.LAG_SMOOTHING;
  }

  // The speed for this lag. A change holds until the lag is back on target, not merely
  // inside the tolerance, so it does not flick at the edge.
  rateForLag(lag, currentRate) {
    const isTooFarBehind = lag > CameraView.TARGET_DELAY_S + CameraView.DELAY_TOLERANCE_S;
    const isTooClose = lag < CameraView.TARGET_DELAY_S - CameraView.DELAY_TOLERANCE_S;
    if (isTooFarBehind) {
      return CameraView.CATCH_UP_RATE;
    }
    if (isTooClose) {
      return CameraView.SLOW_DOWN_RATE;
    }
    const isCatchingUp = currentRate > CameraView.NORMAL_RATE;
    const isSlowingDown = currentRate < CameraView.NORMAL_RATE;
    const hasCaughtUp = isCatchingUp && lag <= CameraView.TARGET_DELAY_S;
    const hasRefilled = isSlowingDown && lag >= CameraView.TARGET_DELAY_S;
    if (hasCaughtUp || hasRefilled) {
      return CameraView.NORMAL_RATE;
    }
    return currentRate;
  }

  // sets the video's speed
  setPlaybackRate(rate) {
    const video = this.video();
    if (video && video.playbackRate !== rate) {
      video.playbackRate = rate;
    }
  }

  // Plays; a refusal that needs a tap asks for one, any other is retried by the next tick.
  playVideo() {
    const session = this.session;
    const playing = this.video().play();
    if (playing && typeof playing.catch === 'function') {
      playing.catch((err) => this.playRefused(err, session));
    }
  }

  // play() was refused. NotAllowedError means the browser wants a tap first (iPhone Safari
  // in Low Power Mode), so the status asks for one; a pause() interrupting play() is an
  // AbortError and is left alone.
  playRefused(err, session) {
    const isNotAllowed = Boolean(err) && err.name === 'NotAllowedError';
    if (!isNotAllowed || session !== this.session || !this.isOpen) {
      return;
    }
    this.needsTap = true;
    this.setStatus(CameraView.STATUS_TAP_TO_PLAY);
  }

  // A tap on the picture: plays it when the browser is waiting for a tap (play() runs inside
  // the tap, which the browser accepts), otherwise brings it back from filling the window.
  stageTapped() {
    if (this.needsTap) {
      this.needsTap = false;
      this.setStatus(CameraView.STATUS_LOADING);
      this.playVideo();
      return;
    }
    this.restoreFromMaximized();
  }

  //// rotation and shape ////

  // Turns the picture as the camera asked, rounded to the nearest quarter.
  applyRotation(headerValue) {
    const degrees = Number.parseInt(headerValue, 10);
    let rotation = 0;
    if (Number.isFinite(degrees)) {
      const quarterTurns = Math.round(degrees / CameraView.DEGREES_PER_QUARTER);
      const wholeDegrees = quarterTurns * CameraView.DEGREES_PER_QUARTER;
      const turnRemainder = wholeDegrees % CameraView.DEGREES_PER_TURN;
      rotation = (turnRemainder + CameraView.DEGREES_PER_TURN) % CameraView.DEGREES_PER_TURN;
    }
    this.rotation = rotation;
    const stage = this.stage();
    stage.style.setProperty('--cam-rotation', `${rotation}deg`);
    stage.classList.toggle(CameraView.QUARTER_CLASS, this.isQuarterTurn());
    this.fitToVideo();
  }

  // is the picture turned a quarter
  isQuarterTurn() {
    const quarterTurns = this.rotation / CameraView.DEGREES_PER_QUARTER;
    return quarterTurns % 2 === 1;
  }

  // Shapes the window to the picture as seen, width and height swapped for a quarter turn.
  fitToVideo() {
    const video = this.video();
    const stage = this.stage();
    if (!video || !stage) {
      return;
    }
    let width = video.videoWidth || CameraView.DEFAULT_WIDTH;
    let height = video.videoHeight || CameraView.DEFAULT_HEIGHT;
    if (this.isQuarterTurn()) {
      [width, height] = [height, width];
    }
    stage.style.setProperty('--cam-aspect', `${width} / ${height}`);
  }

  // Sizes the picture so the whole popup fits the visible screen: the visual viewport where
  // there is one, as a phone's CSS units count what is behind its bars.
  fitToViewport() {
    const popup = this.popup();
    const stage = this.stage();
    if (!this.isOpen || !popup || !stage) {
      return;
    }
    const viewport = window.visualViewport;
    const viewportHeight = viewport ? viewport.height : window.innerHeight;
    // the popup's border, padding and button row
    const popupChrome = popup.offsetHeight - stage.offsetHeight;
    const margins = 2 * CameraView.VIEWPORT_MARGIN_PX;
    const availableHeight = viewportHeight - popupChrome - margins;
    const stageMaxHeight = Math.max(CameraView.MIN_STAGE_HEIGHT_PX, Math.floor(availableHeight));
    stage.style.setProperty('--cam-max-height', `${stageMaxHeight}px`);
  }

  //// fullscreen ////

  // the element in fullscreen, if any
  fullscreenElement() {
    return document.fullscreenElement || document.webkitFullscreenElement || null;
  }

  // Fills the screen with the picture, or goes back. Without the Fullscreen API the popup
  // fills the window instead, and a tap on the picture restores it.
  toggleFullscreen() {
    if (!this.isOpen) {
      return;
    }
    const popup = this.popup();
    if (this.fullscreenElement() || popup.classList.contains(CameraView.MAXIMIZED_CLASS)) {
      this.leaveFullscreen();
      return;
    }
    const stage = this.stage();
    const requestFullscreen = stage.requestFullscreen || stage.webkitRequestFullscreen;
    if (!requestFullscreen) {
      popup.classList.add(CameraView.MAXIMIZED_CLASS);
      return;
    }
    Promise.resolve(requestFullscreen.call(stage)).catch(() => {
      popup.classList.add(CameraView.MAXIMIZED_CLASS);
    });
  }

  // leaves either form of fullscreen
  leaveFullscreen() {
    const popup = this.popup();
    if (popup) {
      popup.classList.remove(CameraView.MAXIMIZED_CLASS);
    }
    if (!this.fullscreenElement()) {
      return;
    }
    const exitFullscreen = document.exitFullscreen || document.webkitExitFullscreen;
    if (exitFullscreen) {
      Promise.resolve(exitFullscreen.call(document)).catch(() => {});
    }
  }

  // a tap on the picture: back from filling the window
  restoreFromMaximized() {
    const popup = this.popup();
    if (popup) {
      popup.classList.remove(CameraView.MAXIMIZED_CLASS);
    }
  }
}
