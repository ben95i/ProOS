//// Camera relay ////
//
// Streams RTSP cameras to the website's camera window:
//
//   GET /api/camera/<name>   live fragmented MP4 of that camera, played by
//                            camera.js through Media Source Extensions
//
// Every camera in CAMERAS gets its own route. Each is relayed by one ffmpeg
// process that only repackages the camera's H.264 (-c copy): nothing is
// decoded or encoded, so it costs a few percent of one core and ~20 MB.
// ffmpeg starts with the first viewer, every further viewer shares it, and
// it is stopped STOP_DELAY_MS after the last viewer leaves -- which in turn
// lets the camera release its own sensor and encoder.
//
// The video is sent a frame at a time, each frame its own MP4 fragment, as
// soon as ffmpeg has it; camera.js keeps a short cushion of it, so playback
// stays smooth while frames arrive unevenly over Wi-Fi.
//
// The last two groups of pictures are kept (a keyframe every second with
// rtspcam -i 15 at 15 fps), so a viewer joining a running relay gets at least
// a second of video at once: enough to start playing straight away. A viewer
// whose connection cannot keep up is skipped forward to the next keyframe
// rather than buffered for, so a slow phone never grows the server's memory.
//
// The response headers carry what the page needs before it can play:
//   X-Camera-Codec     the MediaSource codec string, e.g. avc1.640028
//   X-Camera-Rotation  clockwise degrees to turn the picture: 0/90/180/270,
//                      read from the H.264 display orientation message the
//                      camera sends (rtspcam -r), unless set in CAMERAS
//
// Needs ffmpeg on the server. lighttpd must pass the response through as it
// arrives instead of buffering it: server.stream-response-body = 2 for
// /api/camera/.

const { spawn } = require('child_process');

//// fMP4 helpers ////
//
// ffmpeg hands the relay a fragmented MP4: an init segment (ftyp + moov)
// and then one moof + mdat pair per frame. This section reads just
// enough of it for the relay to work without decoding anything:
//
//   BoxReader         cuts the byte stream from ffmpeg into whole boxes
//   readVideoConfig   the codec string the browser needs, from the moov
//   inspectFrame      does a fragment hold a keyframe, and a rotation
//
// Only box headers and the first byte of each NAL unit are looked at, plus
// the SEI messages until the rotation has been found, so the per-fragment cost
// is a handful of reads on data that is already in memory.

const BOX_HEADER_SIZE = 8;          // 32-bit size + type
const LARGE_BOX_HEADER_SIZE = 16;   // size field of 1, then a 64-bit size
const LARGE_BOX_SIZE_FLAG = 1;
const MAX_BOX_SIZE = 16 * 1024 * 1024; // a box this big means a broken stream

// AVCDecoderConfigurationRecord, the payload of the avcC box
const AVCC_TYPE = 'avcC';
const AVCC_PROFILE_OFFSET = 1;
const AVCC_COMPATIBILITY_OFFSET = 2;
const AVCC_LEVEL_OFFSET = 3;
const AVCC_LENGTH_SIZE_OFFSET = 4;
const AVCC_LENGTH_SIZE_MASK = 0x03;
const AVCC_MIN_SIZE = 5;

// H.264 NAL unit types and the SEI message the camera rotates with
const NAL_TYPE_MASK = 0x1f;
const NAL_TYPE_IDR = 5;
const NAL_TYPE_SEI = 6;
const SEI_DISPLAY_ORIENTATION = 47;        // H.264 Annex D.1.27
const SEI_SIZE_CONTINUES = 0xff;           // type/size bytes add up while 255
const DISPLAY_ORIENTATION_MIN_SIZE = 3;    // flags + 16-bit rotation
const ORIENTATION_CANCEL_BIT = 0x80;
const ORIENTATION_HFLIP_BIT = 0x40;
const ORIENTATION_VFLIP_BIT = 0x20;
const ROTATION_UNITS_PER_TURN = 65536;     // rotation is in 1/65536 turns
const DEGREES_PER_TURN = 360;
const DEGREES_PER_QUARTER = 90;
const HALF_TURN_DEGREES = 180;
const EMULATION_PREVENTION = Buffer.from([0x00, 0x00, 0x03]);

// Cuts a byte stream into whole top-level MP4 boxes and hands each to
// onBox(type, box). Incoming chunks are only joined once a whole box has
// arrived, so a large keyframe split over many pipe reads is copied once.
class BoxReader {
    constructor(onBox) {
        this.onBox = onBox;
        this.chunks = [];
        this.bufferedLength = 0;
        this.neededLength = BOX_HEADER_SIZE;
    }

    push(chunk) {
        this.chunks.push(chunk);
        this.bufferedLength += chunk.length;
        if (this.bufferedLength < this.neededLength) {
            return;
        }
        let data = this.chunks[0];
        if (this.chunks.length > 1) {
            data = Buffer.concat(this.chunks, this.bufferedLength);
        }
        this.chunks = [];
        this.bufferedLength = 0;
        this.neededLength = BOX_HEADER_SIZE;

        let offset = 0;
        while (offset < data.length) {
            const remaining = data.length - offset;
            const boxSize = readBoxSize(data, offset);
            if (boxSize === null) {
                this.neededLength = LARGE_BOX_HEADER_SIZE; // 64-bit size not in yet
                break;
            }
            if (boxSize === 0) {
                this.neededLength = BOX_HEADER_SIZE;       // header not in yet
                break;
            }
            if (remaining < boxSize) {
                this.neededLength = boxSize;
                break;
            }
            const boxEnd = offset + boxSize;
            const type = data.toString('latin1', offset + 4, offset + 8);
            this.onBox(type, data.subarray(offset, boxEnd));
            offset = boxEnd;
        }
        if (offset < data.length) {
            const rest = data.subarray(offset);
            this.chunks.push(rest);
            this.bufferedLength = rest.length;
        }
    }
}

// The size of the box starting at offset: 0 when its header has not fully
// arrived, null when its 64-bit size has not. Throws on sizes that cannot
// be right, which ends the relay instead of buffering without limit.
function readBoxSize(data, offset) {
    const remaining = data.length - offset;
    if (remaining < BOX_HEADER_SIZE) {
        return 0;
    }
    let boxSize = data.readUInt32BE(offset);
    let headerSize = BOX_HEADER_SIZE;
    if (boxSize === LARGE_BOX_SIZE_FLAG) {
        if (remaining < LARGE_BOX_HEADER_SIZE) {
            return null;
        }
        boxSize = Number(data.readBigUInt64BE(offset + BOX_HEADER_SIZE));
        headerSize = LARGE_BOX_HEADER_SIZE;
    }
    if (boxSize < headerSize || boxSize > MAX_BOX_SIZE) {
        throw new Error(`bad MP4 box size ${boxSize}`);
    }
    return boxSize;
}

// how many bytes of header a box has: 16 with a 64-bit size, else 8
function boxHeaderSize(box) {
    if (box.readUInt32BE(0) === LARGE_BOX_SIZE_FLAG) {
        return LARGE_BOX_HEADER_SIZE;
    }
    return BOX_HEADER_SIZE;
}

function toHexByte(value) {
    return value.toString(16).padStart(2, '0');
}

// Reads the H.264 setup out of the moov: the MediaSource codec string
// (avc1.PPCCLL -- profile, compatibility flags, level) and how many bytes
// prefix each NAL unit in the frames. null when there is no H.264 track.
function readVideoConfig(moov) {
    const typeOffset = moov.indexOf(AVCC_TYPE);
    if (typeOffset < 0) {
        return null;
    }
    const recordStart = typeOffset + AVCC_TYPE.length;
    if (recordStart + AVCC_MIN_SIZE > moov.length) {
        return null;
    }
    const profile = moov[recordStart + AVCC_PROFILE_OFFSET];
    const compatibility = moov[recordStart + AVCC_COMPATIBILITY_OFFSET];
    const level = moov[recordStart + AVCC_LEVEL_OFFSET];
    const lengthSizeMinusOne = moov[recordStart + AVCC_LENGTH_SIZE_OFFSET] & AVCC_LENGTH_SIZE_MASK;
    return {
        codec: `avc1.${toHexByte(profile)}${toHexByte(compatibility)}${toHexByte(level)}`,
        nalLengthSize: lengthSizeMinusOne + 1
    };
}

// Walks the NAL units of one fragment's mdat (its frames' NAL units, each
// with a length prefix, back to back). Answers whether it holds a keyframe
// and, when findRotation is set, the
// clockwise rotation its display orientation message asks for (null when
// it carries none).
function inspectFrame(mdat, nalLengthSize, findRotation) {
    let offset = boxHeaderSize(mdat);
    let isKeyframe = false;
    let rotation = null;
    while (offset + nalLengthSize <= mdat.length) {
        const nalSize = mdat.readUIntBE(offset, nalLengthSize);
        const nalStart = offset + nalLengthSize;
        const nalEnd = nalStart + nalSize;
        if (nalSize === 0 || nalEnd > mdat.length) {
            break;
        }
        const nalType = mdat[nalStart] & NAL_TYPE_MASK;
        if (nalType === NAL_TYPE_IDR) {
            isKeyframe = true;
        } else if (nalType === NAL_TYPE_SEI && findRotation && rotation === null) {
            rotation = readSeiRotation(mdat.subarray(nalStart + 1, nalEnd));
        }
        offset = nalEnd;
        // the keyframe leads the fragment: once it (and the rotation, if
        // wanted) is found, the rest of the frames need not be walked
        const hasEverything = isKeyframe && (!findRotation || rotation !== null);
        if (hasEverything) {
            break;
        }
    }
    return { isKeyframe, rotation };
}

// Takes out the 0x03 bytes the encoder inserts after two zero bytes, so
// the SEI fields read as written. Most SEI units have none, and those are
// returned as they are without a copy.
function removeEmulationPrevention(escaped) {
    if (escaped.indexOf(EMULATION_PREVENTION) < 0) {
        return escaped;
    }
    const unescaped = [];
    let zeroCount = 0;
    for (const byte of escaped) {
        const isPreventionByte = zeroCount >= 2 && byte === 0x03;
        if (isPreventionByte) {
            zeroCount = 0;
            continue;
        }
        unescaped.push(byte);
        if (byte === 0x00) {
            zeroCount += 1;
        } else {
            zeroCount = 0;
        }
    }
    return Buffer.from(unescaped);
}

// Reads one SEI value written as a run of 0xff bytes plus a last byte
// (payload type and payload size are both stored this way).
function readSeiNumber(rbsp, position) {
    let value = 0;
    while (position.offset < rbsp.length && rbsp[position.offset] === SEI_SIZE_CONTINUES) {
        value += SEI_SIZE_CONTINUES;
        position.offset += 1;
    }
    if (position.offset >= rbsp.length) {
        return null;
    }
    value += rbsp[position.offset];
    position.offset += 1;
    return value;
}

// Looks through the messages of one SEI NAL unit (header byte already
// skipped) for a display orientation message.
function readSeiRotation(escapedPayload) {
    const rbsp = removeEmulationPrevention(escapedPayload);
    const position = { offset: 0 };
    // the last byte is the rbsp stop bit, not a message
    const messagesEnd = rbsp.length - 1;
    while (position.offset < messagesEnd) {
        const payloadType = readSeiNumber(rbsp, position);
        const payloadSize = readSeiNumber(rbsp, position);
        if (payloadType === null || payloadSize === null) {
            return null;
        }
        const payloadEnd = position.offset + payloadSize;
        if (payloadEnd > rbsp.length) {
            return null;
        }
        if (payloadType === SEI_DISPLAY_ORIENTATION) {
            return readDisplayOrientation(rbsp.subarray(position.offset, payloadEnd));
        }
        position.offset = payloadEnd;
    }
    return null;
}

// Turns a display orientation message into whole clockwise degrees:
// 0, 90, 180 or 270. H.264 states the rotation anticlockwise in 1/65536
// turns. Both flips together are a half turn and are folded in; a single
// mirror flip has no rotation equivalent and is left out.
function readDisplayOrientation(payload) {
    if (payload.length < DISPLAY_ORIENTATION_MIN_SIZE) {
        return null;
    }
    const flagsByte = payload[0];
    if (flagsByte & ORIENTATION_CANCEL_BIT) {
        return 0;
    }
    // the 16-bit rotation starts three bits in: 5 bits, 8 bits, 3 bits
    const rotationHighBits = (flagsByte & 0x1f) << 11;
    const rotationMiddleBits = payload[1] << 3;
    const rotationLowBits = payload[2] >> 5;
    const rotationUnits = rotationHighBits | rotationMiddleBits | rotationLowBits;

    const anticlockwiseDegrees = rotationUnits * DEGREES_PER_TURN / ROTATION_UNITS_PER_TURN;
    const clockwiseDegrees = DEGREES_PER_TURN - anticlockwiseDegrees;
    const quarterTurns = Math.round(clockwiseDegrees / DEGREES_PER_QUARTER);
    let rotation = quarterTurns * DEGREES_PER_QUARTER;

    const isFlippedBothWays = (flagsByte & ORIENTATION_HFLIP_BIT) && (flagsByte & ORIENTATION_VFLIP_BIT);
    if (isFlippedBothWays) {
        rotation += HALF_TURN_DEGREES;
    }
    return rotation % DEGREES_PER_TURN;
}

//// the relay ////

// Route name -> camera. rotation: null reads it from the stream itself, or
// a number of clockwise degrees to use whatever the stream says.
const CAMERAS = {
    doorway: { url: 'rtsp://doorway.home:8554/cam', rotation: null }
};

const ROUTE = '/api/camera/:name';
const FFMPEG_PATH = 'ffmpeg';
const RTSP_TIMEOUT_US = 5000000;   // drop a camera that goes silent for 5 s
// How long ffmpeg probes the stream before it starts writing. The camera's
// SDP already carries the H.264 setup (sprop-parameter-sets), so a short
// probe is enough; frames read during it are still sent.
const ANALYZE_US = 100000;
const START_TIMEOUT_MS = 15000;    // no keyframe by then: give up and retry
const STOP_DELAY_MS = 5000;        // keep running this long after the last viewer
const MAX_CACHED_FRAGMENTS = 64;   // cap on the kept frames (two groups are 30)
// Unsent data allowed to wait for one viewer before it is skipped to the next
// keyframe: several seconds of video, more than the kept groups.
const MAX_VIEWER_BACKLOG_BYTES = 1024 * 1024;

// ffmpeg reads the camera over TCP (no lost packets on Wi-Fi), copies the
// video untouched and writes one MP4 fragment per frame, flushed at once.
const ffmpegArgs = (url) => [
    '-hide_banner', '-loglevel', 'error', '-nostdin',
    '-rtsp_transport', 'tcp',
    '-timeout', String(RTSP_TIMEOUT_US),
    '-fflags', 'nobuffer',
    '-analyzeduration', String(ANALYZE_US),
    '-i', url,
    '-map', '0:v:0', '-c', 'copy', '-an', '-sn', '-dn',
    '-f', 'mp4',
    '-movflags', '+frag_every_frame+empty_moov+default_base_moof',
    '-flush_packets', '1',
    'pipe:1'
];

// One camera: its ffmpeg process and the browsers watching it.
class CameraRelay {
    constructor(name, settings) {
        this.name = name;
        this.settings = settings;
        this.viewers = new Set();
        this.process = null;
        this.isStopping = false;
        this.stopTimer = null;
        this.startTimer = null;
        this.resetStream();
    }

    // forgets everything learned from the last ffmpeg run
    resetStream() {
        this.initParts = [];
        this.initSegment = null;
        this.videoConfig = null;
        this.pendingMoof = null;
        this.previousGroup = [];   // the group of pictures before the newest
        this.currentGroup = [];    // the newest keyframe and the frames after it
        this.rotation = null;
        this.isReady = false;
    }

    log(message) {
        console.log(`camera ${this.name}: ${message}`);
    }

    //// viewers ////

    // A browser asked for the stream. It is answered at once when the relay
    // is already running, or as soon as the first keyframe arrives.
    addViewer(res) {
        const viewer = {
            res,
            isAdmitted: false,     // headers and init segment sent
            needsKeyframe: true    // waiting to start (or restart) at a keyframe
        };
        this.viewers.add(viewer);
        res.on('close', () => this.removeViewer(viewer));
        clearTimeout(this.stopTimer);
        this.stopTimer = null;
        // a relay being shut down is left to finish; it restarts for this
        // viewer as soon as it has
        if (this.isReady && !this.isStopping) {
            this.admitViewer(viewer);
            return;
        }
        if (!this.process) {
            this.startProcess();
        }
    }

    // The browser went away. The last one out starts the stop timer, so a
    // page reload or a quick reopen does not restart the camera.
    removeViewer(viewer) {
        if (!this.viewers.delete(viewer)) {
            return;
        }
        if (this.viewers.size > 0 || !this.process || this.stopTimer) {
            return;
        }
        this.stopTimer = setTimeout(() => {
            this.stopTimer = null;
            if (this.viewers.size === 0) {
                this.stopProcess();
            }
        }, STOP_DELAY_MS);
    }

    // Sends the headers, the init segment and the kept groups of pictures,
    // after which the viewer gets every new frame live.
    admitViewer(viewer) {
        viewer.isAdmitted = true;
        viewer.res.writeHead(200, {
            'Content-Type': 'video/mp4',
            'Cache-Control': 'no-store',
            'X-Accel-Buffering': 'no',
            'X-Camera-Codec': this.videoConfig.codec,
            'X-Camera-Rotation': String(this.rotation)
        });
        if (viewer.res.socket) {
            viewer.res.socket.setNoDelay(true);
        }
        if (!this.send(viewer, this.initSegment)) {
            return;
        }
        const keptFragments = this.previousGroup.concat(this.currentGroup);
        if (keptFragments.length === 0) {
            return; // nothing kept: it starts at the next keyframe
        }
        viewer.needsKeyframe = false;
        for (const fragment of keptFragments) {
            if (!this.send(viewer, fragment)) {
                return;
            }
        }
    }

    // Writes to one viewer; false when skipped. While more than
    // MAX_VIEWER_BACKLOG_BYTES still wait to go out to it, nothing more is
    // queued for it, and it picks up again at the first keyframe after its
    // connection has caught up.
    send(viewer, data) {
        if (viewer.res.writableLength > MAX_VIEWER_BACKLOG_BYTES) {
            viewer.needsKeyframe = true;
            return false;
        }
        viewer.res.write(data);
        return true;
    }

    // Passes one new fragment to every admitted viewer; one waiting for a
    // keyframe gets nothing until this is one.
    broadcast(fragment, isKeyframe) {
        for (const viewer of this.viewers) {
            if (!viewer.isAdmitted) {
                continue;
            }
            if (viewer.needsKeyframe) {
                if (!isKeyframe) {
                    continue;
                }
                viewer.needsKeyframe = false;
            }
            this.send(viewer, fragment);
        }
    }

    //// ffmpeg ////

    startProcess() {
        this.resetStream();
        this.isStopping = false;
        const child = spawn(FFMPEG_PATH, ffmpegArgs(this.settings.url), {
            stdio: ['ignore', 'pipe', 'pipe']
        });
        this.process = child;
        this.log('relay started');

        let lastError = 'stream ended';
        let hasEnded = false;
        const ended = () => {
            if (hasEnded) return;
            hasEnded = true;
            this.processEnded(child, lastError);
        };

        const boxReader = new BoxReader((type, box) => this.handleBox(type, box));
        child.stdout.on('data', (chunk) => {
            try {
                boxReader.push(chunk);
            } catch (err) {
                lastError = err.message;
                child.kill('SIGKILL');
            }
        });
        // ffmpeg only prints errors at this log level; the last line is the
        // reason it stopped
        child.stderr.on('data', (text) => {
            const lines = text.toString().trim().split('\n');
            lastError = lines[lines.length - 1];
        });
        child.on('error', (err) => {
            lastError = err.message;
            ended();
        });
        child.on('close', ended);

        clearTimeout(this.startTimer);
        this.startTimer = setTimeout(() => {
            if (this.process === child && !this.isReady) {
                lastError = 'no video from camera';
                child.kill('SIGKILL');
            }
        }, START_TIMEOUT_MS);
    }

    stopProcess() {
        if (!this.process) {
            return;
        }
        this.isStopping = true;
        this.process.kill('SIGTERM');
    }

    // ffmpeg has gone. Viewers that were watching are ended (the page
    // reconnects by itself); viewers still waiting get an error, unless the
    // stop was ours and they arrived during it, in which case ffmpeg is
    // simply started again for them.
    processEnded(child, reason) {
        if (this.process !== child) {
            return;
        }
        this.process = null;
        clearTimeout(this.startTimer);
        const wasStopping = this.isStopping;
        this.isStopping = false;
        if (wasStopping) {
            this.log('relay stopped');
        } else {
            this.log(`relay ended: ${reason}`);
        }
        for (const viewer of [...this.viewers]) {
            if (viewer.isAdmitted) {
                this.viewers.delete(viewer);
                viewer.res.end();
            } else if (!wasStopping) {
                this.viewers.delete(viewer);
                viewer.res.status(503).json(`camera ${this.name} unavailable: ${reason}`);
            }
        }
        this.resetStream();
        if (this.viewers.size > 0) {
            this.startProcess();
        }
    }

    //// the stream ////

    handleBox(type, box) {
        switch (type) {
            case 'ftyp':
                this.initParts = [box];
                break;
            case 'moov':
                this.initParts.push(box);
                this.initSegment = Buffer.concat(this.initParts);
                this.initParts = [];
                this.videoConfig = readVideoConfig(box);
                if (!this.videoConfig) {
                    throw new Error('camera stream has no H.264 video');
                }
                break;
            case 'moof':
                this.pendingMoof = box;
                break;
            case 'mdat':
                this.handleFrame(box);
                break;
            default:
                break; // nothing else is needed by the browser
        }
    }

    // One fragment (moof + mdat): one frame. Looks at it once for everyone,
    // keeps it for viewers still to come, and passes it on.
    handleFrame(mdat) {
        const moof = this.pendingMoof;
        this.pendingMoof = null;
        if (!moof || !this.videoConfig) {
            return;
        }
        const isRotationUnknown = this.rotation === null;
        const frameInfo = inspectFrame(mdat, this.videoConfig.nalLengthSize, isRotationUnknown);
        if (isRotationUnknown && frameInfo.rotation !== null) {
            this.rotation = frameInfo.rotation;
        }

        const fragment = Buffer.concat([moof, mdat]);
        this.keepFragment(fragment, frameInfo.isKeyframe);

        if (!this.isReady) {
            if (frameInfo.isKeyframe) {
                this.becomeReady();
            }
            return;
        }
        this.broadcast(fragment, frameInfo.isKeyframe);
    }

    // Keeps the last two groups of pictures, each from a keyframe on, for
    // admitViewer(). Frames before the first keyframe are not kept, as
    // nothing can decode them; groups too long to keep are dropped, and new
    // viewers then start at the next keyframe.
    keepFragment(fragment, isKeyframe) {
        if (isKeyframe) {
            this.previousGroup = this.currentGroup;
            this.currentGroup = [fragment];
            return;
        }
        if (this.currentGroup.length === 0) {
            return;
        }
        const keptCount = this.previousGroup.length + this.currentGroup.length;
        if (keptCount >= MAX_CACHED_FRAGMENTS) {
            this.previousGroup = [];
            this.currentGroup = [];
            return;
        }
        this.currentGroup.push(fragment);
    }

    // The first keyframe is in: the codec and the rotation are known, so
    // everyone waiting can be answered.
    becomeReady() {
        clearTimeout(this.startTimer);
        const configuredRotation = this.settings.rotation;
        if (typeof configuredRotation === 'number') {
            this.rotation = configuredRotation;
        } else if (this.rotation === null) {
            this.rotation = 0; // the camera sends no orientation
        }
        this.isReady = true;
        this.log(`streaming ${this.videoConfig.codec}, rotation ${this.rotation}`);
        for (const viewer of this.viewers) {
            if (!viewer.isAdmitted) {
                this.admitViewer(viewer);
            }
        }
    }
}

// Mounts one route for every camera in CAMERAS.
function registerCameraRoutes(app) {
    const relays = new Map();
    for (const [name, settings] of Object.entries(CAMERAS)) {
        relays.set(name, new CameraRelay(name, settings));
    }

    app.get(ROUTE, (req, res) => {
        const relay = relays.get(req.params.name);
        if (!relay) {
            return res.status(404).json(`unknown camera`);
        }
        relay.addViewer(res);
    });

    // ffmpeg would notice the closed pipe on its own; this is quicker
    process.on('exit', () => {
        for (const relay of relays.values()) {
            relay.stopProcess();
        }
    });
}

module.exports = { registerCameraRoutes };
