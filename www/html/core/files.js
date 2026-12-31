// Automate - saved files: reading and writing the page's files in the RAM disk through
// the API (readFile(), writeFile()), and the edit lock two windows share a file by
// (FileLock).

import { HttpError, reportError, reportNotConnected } from './error.js';
import { sleep, fileRows, isNumeric } from './utils.js';
import { apiURL, trackPromise, awaitQuiet } from './api.js';

//// file transfer ////

// The device's RAM disk folders the page reads and writes: its saved files (and every
// command's output), the default, and its edit locks (FileLock).
export const STORE_FOLDER = 'store';

export const LOCKS_FOLDER = 'locks';

// read / write URL for one file on the device, in store/ unless a folder is given:
// fileURL('write', 'lists', LOCKS_FOLDER) -> '/api/write?file=lists&folder=locks'
export function fileURL(action, file, folder = STORE_FOLDER) {
  return apiURL(`api/${action}`, { file: file, folder: folder });
}

// the file a fileURL() names: '…/api/read?file=lists' -> 'lists'
function fileNameOf(url) {
  return new URL(url, location.href).searchParams.get('file');
}

// A request lost on the way (no answer, or the proxy's 502-504) is retried after
// these pauses. An answer from the API stands; every write replaces the whole file.
const FILE_RETRY_MS = [250, 750];

const FILE_RETRY_STATUS = [502, 503, 504];

// Last failed file request for reportFileFailure(): { file, status, text, attempts,
// time }, status null when nothing answered.
const FILE_FAILURE_MAX_AGE_MS = 10000;

let lastFileFailure = null;

// { ok, status, text } once the server answered, or null when it never did. The body
// is read in the same try, so a connection dropped mid-answer counts as lost.
async function fileRequest(url, options) {
  let attempt = 0;
  for (;;) {
    let answer = null;
    try {
      const response = await fetch(url, options);
      answer = {
        ok: response.ok,
        status: response.status,
        text: await response.text()
      };
    } catch (error) {
      answer = null;
    }
    let lost = true;
    if (answer !== null) {
      lost = FILE_RETRY_STATUS.includes(answer.status);
    }
    if (!lost || attempt >= FILE_RETRY_MS.length) {
      if (answer === null || answer.ok !== true) {
        recordFileFailure(fileNameOf(url), answer, attempt);
      }
      return answer;
    }
    await sleep(FILE_RETRY_MS[attempt]);
    attempt += 1;
  }
}

// keeps one failed file request for reportFileFailure()
function recordFileFailure(fileName, answer, attempt) {
  const attempts = attempt - -1;
  let status = null;
  let text = '';
  if (answer !== null) {
    status = answer.status;
    text = answer.text;
  }
  lastFileFailure = {
    file: fileName,
    status: status,
    text: text,
    attempts: attempts,
    time: Date.now()
  };
}

// Reports why a file request just failed: Not connected when nothing answered, or
// an exception with the server's answer. reportFileFailure('saving the bookmarks')
export function reportFileFailure(what) {
  const failure = lastFileFailure;
  let failureAge = Infinity;
  if (failure !== null) {
    failureAge = Date.now() - failure.time;
  }
  if (failureAge > FILE_FAILURE_MAX_AGE_MS) {
    reportNotConnected(what);
    return;
  }
  const doing = `${what} (${failure.file})`;
  if (failure.status === null) {
    let tries = `${failure.attempts} tries`;
    if (failure.attempts === 1) {
      tries = '1 try';
    }
    reportNotConnected(doing, `No answer from ${location.hostname} after ${tries}.`);
    return;
  }
  reportError(doing, new HttpError(failure.status, failure.text));
}

// The file's text as it was written, or null when the server cannot be reached or its
// answer cannot be read; folder as fileURL()'s. The API answers the text as a JSON string,
// which is decoded here, so a quote or a backslash in the file comes back as it was saved.
// readFile('lists') -> '0|Shopping|0|Milk|0\n'
export async function readFile(file, folder = STORE_FOLDER) {
  const answer = await fileRequest(fileURL('read', file, folder), { method: 'GET' });
  if (answer === null || answer.ok !== true) {
    return null;
  }
  let fileText = null;
  try {
    fileText = JSON.parse(answer.text);
  } catch (error) {
    fileText = null;
  }
  if (typeof fileText !== 'string') {
    // not a file's text: reported as an unreadable answer, and never taken for the file
    recordFileFailure(file, answer, 0);
    return null;
  }
  return fileText;
}

// true only when the server confirms the write; folder as fileURL()'s
export async function writeFile(file, text, folder = STORE_FOLDER) {
  const answer = await fileRequest(fileURL('write', file, folder), {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain' },
    body: text
  });
  return answer !== null && answer.ok === true;
}

// Hands a file to the browser to send as the page goes away, when ordinary requests
// get cancelled. Answers only whether the browser accepted it; folder as fileURL()'s.
export function sendFileBeacon(file, text, folder = STORE_FOLDER) {
  const blob = new Blob([text], { type: 'text/plain' });
  return navigator.sendBeacon(fileURL('write', file, folder), blob) === true;
}

//// shared edit lock ////

const LOCK_EXPIRE_MS = 75000; // a lock left behind is ignored after this

const LOCK_BEAT_MS = 15000;   // the owner re-stamps this often

const LOCK_SETTLE_MS = 600;   // lets a competing claim land before checking

// One editor at a time for a file several browsers open: the lock file, named as the file
// it guards (locks/lists.txt), holds one row, OWNER_TOKEN|TIMESTAMP, free when its token is
// blank or its stamp has expired. See www/CLAUDE.md, *The shared helpers*.

export class FileLock {

  // options: file (the lock file's name in locks/), onLost()
  constructor(options) {
    this.file = options.file;
    this.onLost = options.onLost;
    this.owned = false;
    this.beatTimer = null;
    this.confirming = null;
    this.writing = null; // lock row on the wire, so writes cannot overtake
    this.checkedAt = 0;  // when the row was last known to be this window's (ms)
    // identifies this window in the lock row
    this.token = Date.now().toString(36) + Math.random().toString(36).substring(2, 8);
  }

  // the whole file: one row, held by this window or free
  line(held) {
    if (held === true) {
      return `${this.token}|${Date.now()}\n`;
    }
    return "|0\n";
  }

  // lock file text -> { token, stamp }; anything unreadable counts as free
  parse(text) {
    const free = { token: "", stamp: 0 };
    if (typeof text !== 'string' || text === "") {
      return free;
    }
    const rows = fileRows(text);
    if (rows.length === 0) {
      return free;
    }
    const cols = rows[0].split('|');
    if (cols.length < 2 || !isNumeric(cols[1])) {
      return free;
    }
    return { token: cols[0], stamp: Number(cols[1]) };
  }

  // is someone else editing, recently enough that they have not gone away
  busy(text) {
    if (text === null) {
      return false; // nothing to go on; claim() refuses on its own
    }
    const row = this.parse(text);
    if (row.token === "" || row.token === this.token) {
      return false;
    }
    return (Date.now() - row.stamp) < LOCK_EXPIRE_MS;
  }

  // the lock file text, or null
  async read() {
    return await readFile(this.file, LOCKS_FOLDER);
  }

  // Hands the free row to the browser to send as the page goes away. Answers only
  // whether the browser accepted it; the caller then calls abandon().
  sendFreeBeacon() {
    return sendFileBeacon(this.file, this.line(false), LOCKS_FOLDER);
  }

  // One write at a time, in order: a retried re-stamp landing after the free row
  // would leave the lock held by a window that has gone.
  write(text) {
    const previous = this.writing;
    return trackPromise(this, 'writing', this.runWrite(previous, text));
  }

  // waits for the previous write, then writes
  async runWrite(previous, text) {
    await awaitQuiet(previous);
    return await writeFile(this.file, text, LOCKS_FOLDER);
  }

  // Takes the lock, given the lock file's text. False when another window holds it, or on a failure.
  async claim(lockText) {
    if (lockText === null) {
      return false; // unreadable, so do not assume it is free
    }
    if (this.busy(lockText)) {
      return false;
    }
    this.owned = true;
    const sent = await this.write(this.line(true));
    if (sent !== true) {
      this.owned = false;
      return false;
    }
    this.checkedAt = Date.now();
    this.startBeat();
    return true;
  }

  // Does the lock file's text show the lock is no longer this window's? Text that could
  // not be read (null) is nothing to go on, so the claim stands.
  takenAway(text) {
    if (text === null) {
      return false;
    }
    return this.parse(text).token !== this.token;
  }

  // gives the lock up without writing: another window's row is in the file
  standDown() {
    this.stopBeat();
    this.owned = false;
    this.onLost();
  }

  // Reads the row back after the settle pause: of two windows that claimed together,
  // the one whose token is not in the file stands down. Runs in the background;
  // settle() holds later writes until it lands.
  confirm() {
    return trackPromise(this, 'confirming', this.runConfirm());
  }

  // the confirm itself; true unless the lock was lost
  async runConfirm() {
    await sleep(LOCK_SETTLE_MS);
    if (this.owned !== true) {
      return true; // released or abandoned during the pause
    }
    const text = await this.read();
    if (!this.takenAway(text)) {
      return true;
    }
    this.standDown();
    return false;
  }

  // waits for a running confirm, so nothing is written while ownership is unknown
  async settle() {
    await awaitQuiet(this.confirming);
  }

  // starts re-stamping
  startBeat() {
    this.stopBeat();
    this.beatTimer = setInterval(() => this.refresh(), LOCK_BEAT_MS);
  }

  // stops re-stamping
  stopBeat() {
    if (this.beatTimer !== null) {
      clearInterval(this.beatTimer);
      this.beatTimer = null;
    }
  }

  // Re-stamps the lock so it does not expire under an open window, reading the row back
  // first, as a phone that slept may have lost the lock to another window, and re-stamping
  // unread would take it back from under it. True while the lock is still this window's.
  async refresh() {
    if (this.owned !== true) {
      return false;
    }
    // no row of this window's own on the wire while the file is read
    await awaitQuiet(this.writing);
    const text = await this.read();
    if (this.owned !== true) {
      return false; // released, or lost to another read, meanwhile
    }
    if (this.takenAway(text)) {
      this.standDown();
      return false;
    }
    if (text !== null) {
      this.checkedAt = Date.now();
    }
    await this.write(this.line(true));
    return this.owned === true;
  }

  // For the caller about to write the guarded file: true while the lock is this window's.
  // The beat checks it every LOCK_BEAT_MS; only when no check ran for as long as a stamp
  // lasts (the page slept) is the row read again first.
  async stillOwned() {
    if (this.owned !== true) {
      return false;
    }
    const sinceCheck = Date.now() - this.checkedAt;
    if (sinceCheck < LOCK_EXPIRE_MS) {
      return true;
    }
    return await this.refresh();
  }

  // writes the free row, after any confirm has settled
  async release() {
    this.stopBeat();
    await this.settle();
    if (this.owned !== true) {
      return true;
    }
    this.owned = false;
    return await this.write(this.line(false));
  }

  // drops the claim without writing anything
  abandon() {
    this.stopBeat();
    this.owned = false;
  }
}
