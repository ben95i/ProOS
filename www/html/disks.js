// Automate - Disks window (Server > Options > Disks): the Proxmox host's storage as a
// tree in the LAN Scanner's list. Each pool opens to its vdevs, their disks and its
// datasets, each ext4 file system to its disk, and a disk opens in place to its SMART
// data, with every attribute a press further. The datastore's ZFS snapshots are a node
// of its dataset, closed to begin with: one node per label (hourly, daily ...), each
// snapshot a row in it, newest first, with when it was taken, when it rolls off and the
// space it holds. Close, Back and Refresh under the list.
// Everything comes from the host's disk-status.sh through GET /api/disks/status
// (nodeapi/disks.js), read when the window opens and on Refresh, Refresh's spinner
// turning while it reads. Until the first read lands, the server windows' loading gauge
// (loadgauge.js) stands alone in the window, its title hidden, at the VMs window's size.
// The backup wizard opens it as one backup drive's view (openDisksWindow's backupPool):
// its last backup, free space, mount point and pool health first, then its pool alone,
// each of its disks open to its SMART data.
// Loaded on demand by server.js; App.disksWindow while open.

import { promptWindow, onButtons, gridButtonTemplate, closeButtonTemplate,
  showSpinner, apiURL, windowTitleTemplate, sizeText, fahrenheit,
  fahrenheitText } from './utils.js';
import { removeDropdowns, spinnerIds } from './dropdowns.js';
import { LoadGauge, loadGaugeTemplate } from './loadgauge.js';
import { HttpError, reportError } from './error.js';

//// settings ////

const STATUS_ROUTE = 'api/disks/status';
const WINDOW_ID = 'disks__prompt';
const WINDOW_ICON = 'fad fa-hdd';
const WINDOW_TITLE = 'Disks';
// a backup drive's view: its title before the pool's name, and its Backup node's icon
// (the backup wizard's)
const BACKUP_TITLE = 'Backup drive';
const BACKUP_ICON = 'fad fa-sync';
// the dataset under a backup pool that the backups are written to
const BACKUP_DATASET = 'extbkp';
// a backup drive with less than this share of its space free has it in yellow, as the
// backup wizard does
const LOW_SPACE_FRACTION = 0.1;
// on a window given its size by its opener (openDisksWindow's frame)
const FRAMED_CLASS = 'disks__prompt--framed';
const LIST_ID = 'disks__list';
const REFRESH_BUTTON = spinnerIds('disks__refresh');

// The loading gauge (loadgauge.js) until the first read lands: a read of about
// LOAD_EXPECTED_MS fills two thirds of its bar, and one still waiting after LOAD_SLOW_MS
// says the drives are slow (smartctl may take 20 s on one, and the API gives up at 60 s)
const LOAD_EXPECTED_MS = 4000;
const LOAD_SLOW_MS = 10000;
// each loading state's icon, word, line under the bar and tone; <count> is the drives'
// count
const LOAD_STATES = {
  asking:  { icon: WINDOW_ICON, word: 'Loading', line: 'Submitted request to read the drives' },
  slow:    { icon: 'fad fa-hourglass-half', word: 'Loading', line: 'The drives are slow to answer' },
  drawing: { icon: WINDOW_ICON, word: 'Loading', line: 'Loading <count> drives' },
  offline: { icon: 'fad fa-wifi-slash', word: 'No answer', line: 'Press Refresh to try again', tone: 'failed' }
};
// A disk needs a look from these: a temperature at or over its kind's limit (°C), an
// SSD worn this far (%)
const HDD_HOT_CELSIUS = 50;
const SSD_HOT_CELSIUS = 65;

// A SMART attribute read in °C (Temperature_Celsius, Airflow_Temperature_Cel), whose raw
// value ('39', '39 (Min/Max 18/49)') the table shows in °F, its name without the unit. A
// Seagate's other packed fields after the reading ('44 (0 8 0 0 0)') are not
// temperatures, and are left out.
const TEMPERATURE_ATTRIBUTE_PATTERN = /Temperature/i;
const TEMPERATURE_RAW_PATTERN = /^(\d+)(?: \(Min\/Max (\d+)\/(\d+)\)| \([^)]*\))?$/;
const TEMPERATURE_UNIT_PATTERN = / Cel(sius)?$/i;
const WEAR_WARN_PERCENT = 90;
// the line zpool status gives a pool with no errors
const NO_POOL_ERRORS = 'No known data errors';
// zpool status' groups of devices, drawn as a group rather than a vdev
const DEVICE_GROUPS = ['logs', 'cache', 'spares', 'special', 'dedup'];
// a vdev's name in zpool status: mirror-0, raidz1-0, draid2:4d:6c:1s-0
const VDEV_PATTERN = /^(mirror|raidz\d?|draid\d?)\S*-\d+$/;

// zfs-auto-snapshot's labels, in the tree's order (any other follows, then the
// snapshots it did not take): each one's name and the time between two snapshots
const SNAPSHOT_LABELS = {
  frequent: { name: 'Frequent', every: { minutes: 15 } },
  hourly: { name: 'Hourly', every: { hours: 1 } },
  daily: { name: 'Daily', every: { days: 1 } },
  weekly: { name: 'Weekly', every: { days: 7 } },
  monthly: { name: 'Monthly', every: { months: 1 } }
};
const OTHER_LABEL = 'other';
const OTHER_LABEL_NAME = 'Other';
// zfs-auto-snap_hourly-2026-12-12-1417 -> hourly
const AUTO_SNAPSHOT_PATTERN = /^zfs-auto-snap_([a-z]+)-\d{4}-/;

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const HOUR_MS = 3600000;
const DAY_MS = 86400000;
// power-on hours in a month, for the age of a drive
const HOURS_PER_MONTH = 730;

//// API ////

// Reads the status: { updated, pools, datasets, filesystems, disks, snapshots }
// (nodeapi/disks.js), or throws HttpError.
async function requestStatus() {
  const response = await fetch(apiURL(STATUS_ROUTE), { cache: 'no-store' });
  const answerText = await response.text();
  if (!response.ok) {
    throw new HttpError(response.status, answerText);
  }
  return JSON.parse(answerText);
}

//// text ////

// Text from the host as markup that shows it as it is: 'a<b' -> 'a&lt;b'
function escapeText(text) {
  const replacements = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  return String(text).replace(/[&<>"']/g, character => replacements[character]);
}

// Whether a reading has something to show: not unknown and not exactly 0, which the
// window leaves out (an error count's 0 is shown, as 0 is its reading).
// hasReading(0) -> false, hasReading(null) -> false, hasReading(42) -> true
function hasReading(value) {
  if (value === null || value === undefined || value === '') {
    return false;
  }
  return value !== 0;
}

// a line's parts joined by ' · ', the empty ones left out: ['4 TB', '', '3 y'] -> '4 TB · 3 y'
function joinParts(parts) {
  const shownParts = parts.filter(part => part !== '');
  return shownParts.join(' · ');
}

// a number with its thousands grouped, or nothing when unknown: 38920 -> '38,920'
function countText(number) {
  if (number === null || number === undefined) {
    return '';
  }
  return number.toLocaleString('en-US');
}

// a reading's number with its thousands grouped, or nothing when unknown or 0
function readingCountText(number) {
  if (!hasReading(number)) {
    return '';
  }
  return countText(number);
}

// the right column's size over its label ('71.8 GB' over 'used'), the size alone with an
// empty label, or nothing when the size is unknown or 0
function rightSize(bytes, label) {
  if (!hasReading(bytes)) {
    return '';
  }
  return rightTwo(sizeText(bytes), label);
}

// a drive's sold size, in decimal units: 4000787030016 -> '4 TB', 480103981056 -> '480 GB'
function driveSizeText(bytes) {
  if (!hasReading(bytes)) {
    return '';
  }
  const terabytes = bytes / 1e12;
  if (terabytes >= 1) {
    return `${Math.round(terabytes)} TB`;
  }
  const gigabytes = bytes / 1e9;
  return `${Math.round(gigabytes)} GB`;
}

// power-on hours as years and months, or nothing under a month (or unknown):
// 38920 -> '4 y 5 mo', 9120 -> '1 y', 300 -> ''
function powerOnText(hours) {
  if (!hasReading(hours)) {
    return '';
  }
  const months = Math.floor(hours / HOURS_PER_MONTH);
  const years = Math.floor(months / 12);
  const restMonths = months % 12;
  if (months === 0) {
    return '';
  }
  if (years === 0) {
    return `${restMonths} mo`;
  }
  if (restMonths === 0) {
    return `${years} y`;
  }
  return `${years} y ${restMonths} mo`;
}

// a time of day: 14:17
function clockText(when) {
  const minutes = String(when.getMinutes()).padStart(2, '0');
  return `${when.getHours()}:${minutes}`;
}

// a day: 'Nov 8'
function dayText(when) {
  return `${MONTHS[when.getMonth()]} ${when.getDate()}`;
}

// a day with its weekday: 'Thu Dec 10'
function longDayText(when) {
  return `${DAYS[when.getDay()]} ${dayText(when)}`;
}

// a time near now, as the page says it: 'today 14:17', 'yesterday 15:17', 'tomorrow 9:17'
// or a day ('Thu Dec 10' within a week, else 'Nov 8'); withTime false leaves the time out
function whenText(when, now, withTime = true) {
  const dayNames = [['today', 0], ['yesterday', -1], ['tomorrow', 1]];
  for (const [dayName, dayOffset] of dayNames) {
    const day = new Date(now);
    day.setDate(day.getDate() - -dayOffset);
    if (day.toDateString() === when.toDateString()) {
      if (withTime) {
        return `${dayName} ${clockText(when)}`;
      }
      return dayName;
    }
  }
  const daysAway = Math.abs(now - when) / DAY_MS;
  if (daysAway < 7) {
    return longDayText(when);
  }
  return dayText(when);
}

// how long ago: '23 min ago', '6 h ago', '3 d ago', '4 mo ago'
function ageText(when, now) {
  const minutes = Math.round((now - when) / 60000);
  if (minutes < 60) {
    return `${minutes} min ago`;
  }
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    return `${hours} h ago`;
  }
  const days = Math.floor(hours / 24);
  if (days < 45) {
    return `${days} d ago`;
  }
  const months = Math.floor(days / 30);
  return `${months} mo ago`;
}

// A drive's model from its /dev/disk/by-id name, for a drive asleep or not answering,
// whose own is not read: its bus, then the model with _ for spaces, then the serial
// after the last _, which is left out.
// idNameModel('ata-WDC_WD40EFPX-68C6CN0_WD-WXK2AA2PX1YR') -> 'WDC WD40EFPX-68C6CN0'
function idNameModel(idName) {
  const withoutBus = idName.replace(/^[a-z]+-/, '');
  const serialStart = withoutBus.lastIndexOf('_');
  if (serialStart <= 0) {
    return withoutBus;
  }
  const modelPart = withoutBus.slice(0, serialStart);
  return modelPart.replace(/_/g, ' ');
}

// A drive's serial from its /dev/disk/by-id name, for a drive asleep or not answering,
// whose own is not read: the part after the last _, or nothing when it has none.
// idNameSerial('ata-WDC_WD40EFPX-68C6CN0_WD-WXK2AA2PX1YR') -> 'WD-WXK2AA2PX1YR'
function idNameSerial(idName) {
  const withoutBus = idName.replace(/^[a-z]+-/, '');
  const serialStart = withoutBus.lastIndexOf('_');
  if (serialStart <= 0) {
    return '';
  }
  return withoutBus.slice(serialStart + 1);
}

// a device path's last part, without its partition: '/dev/disk/by-id/ata-X_123-part1'
// -> 'ata-X_123'
function deviceShortName(devicePath) {
  const pathParts = devicePath.split('/');
  const lastPart = pathParts[pathParts.length - 1];
  return lastPart.replace(/-part\d+$/, '');
}

//// health ////

// A disk's health: { state, notes }, state ok, warn (needs a look), fail (failing) or off
// (asleep), notes what made it so, most serious first. device is its pool device (its
// ZFS state and error counts), or null.
// diskHealth({ reallocated: 8, errorCount: 2, ... }, null)
// -> { state: 'warn', notes: ['8 reallocated', '2 errors logged'] }
function diskHealth(disk, device) {
  const failNotes = [];
  const warnNotes = [];
  if (device !== null) {
    zfsDeviceNotes(device, failNotes, warnNotes);
  }
  if (disk.power === 'standby') {
    return { state: failNotes.length > 0 ? 'fail' : 'off', notes: failNotes.concat(['Asleep']) };
  }
  if (disk.power === 'missing') {
    warnNotes.push('No SMART answer');
  }
  if (disk.smart === 'FAILED') {
    failNotes.push('SMART failed');
  }
  if (disk.pending > 0) {
    failNotes.push(`${disk.pending} pending`);
  }
  if (disk.uncorrectable > 0) {
    failNotes.push(`${disk.uncorrectable} uncorrectable`);
  }
  disk.attributes.forEach(attribute => {
    if (attribute.failed === 'now') {
      failNotes.push(`${attribute.name} failing`);
    }
  });
  if (disk.reallocated > 0) {
    warnNotes.push(`${disk.reallocated} reallocated`);
  }
  if (disk.errorCount > 0) {
    warnNotes.push(`${disk.errorCount} errors logged`);
  }
  if (disk.crc > 0) {
    warnNotes.push(`${disk.crc} CRC errors`);
  }
  let hotLimit = HDD_HOT_CELSIUS;
  if (disk.rotation === 0) {
    hotLimit = SSD_HOT_CELSIUS;
  }
  if (disk.temp !== null && disk.temp >= hotLimit) {
    warnNotes.push(fahrenheitText(disk.temp));
  }
  if (disk.lastTest !== null && disk.lastTest.passed === false) {
    warnNotes.push('Self-test failed');
  }
  if (disk.wearUsed !== null && disk.wearUsed >= WEAR_WARN_PERCENT) {
    warnNotes.push(`${disk.wearUsed}% worn`);
  }
  const notes = failNotes.concat(warnNotes);
  if (failNotes.length > 0) {
    return { state: 'fail', notes: notes };
  }
  if (warnNotes.length > 0) {
    return { state: 'warn', notes: notes };
  }
  return { state: 'ok', notes: notes };
}

// Adds a pool device's ZFS troubles to a disk's notes: a state other than ONLINE
// (DEGRADED needs a look, any other is failing) and read, write or checksum errors.
function zfsDeviceNotes(device, failNotes, warnNotes) {
  if (device.state === 'DEGRADED') {
    warnNotes.push('ZFS degraded');
  } else if (device.state !== null && device.state !== 'ONLINE' && device.state !== 'AVAIL') {
    failNotes.push(`ZFS ${device.state.toLowerCase()}`);
  }
  if (zfsErrorCount(device) > 0) {
    warnNotes.push('ZFS errors');
  }
}

// a device's read, write and checksum errors added up, a short count (1.2K) as one
// error at least: { read: '0', write: '2', cksum: '1.2K' } -> 3
function zfsErrorCount(device) {
  let errorCount = 0;
  [device.read, device.write, device.cksum].forEach(count => {
    if (count === null || count === '0') {
      return;
    }
    const countNumber = Number(count);
    if (Number.isNaN(countNumber)) {
      errorCount += 1;
    } else {
      errorCount += countNumber;
    }
  });
  return errorCount;
}

// A pool's state: ok while ONLINE with no errors, warn while DEGRADED or with errors,
// fail otherwise (FAULTED, UNAVAIL, SUSPENDED).
function poolState(pool) {
  if (pool.health !== 'ONLINE' && pool.health !== 'DEGRADED') {
    return 'fail';
  }
  const devicesWithErrors = pool.devices.filter(device => zfsErrorCount(device) > 0);
  const scanErrors = pool.scan.errors !== null && pool.scan.errors > 0;
  const dataErrors = pool.errors !== null && pool.errors !== NO_POOL_ERRORS;
  if (pool.health === 'DEGRADED' || devicesWithErrors.length > 0 || scanErrors || dataErrors) {
    return 'warn';
  }
  return 'ok';
}

// a pool's last scrub or resilver: 'scrubbed Nov 8, 0 errors', 'scrub 41% done'
function scanText(scan, now) {
  const scanName = scan.kind === 'resilver' ? 'resilver' : 'scrub';
  if (scan.state === 'running') {
    const percentText = scan.percent === null ? '' : ` ${Math.floor(scan.percent)}%`;
    return `${scanName}${percentText} done`;
  }
  if (scan.state === 'paused') {
    return `${scanName} paused`;
  }
  if (scan.state === 'canceled' && scan.time !== null) {
    return `${scanName} canceled ${whenText(new Date(scan.time), now, false)}`;
  }
  if (scan.state === 'finished' && scan.time !== null) {
    const doneWord = scan.kind === 'resilver' ? 'resilvered' : 'scrubbed';
    const doneText = `${doneWord} ${whenText(new Date(scan.time), now, false)}`;
    if (scan.errors === null) {
      return doneText;
    }
    const errorsText = scan.errors === 1 ? '1 error' : `${countText(scan.errors)} errors`;
    return `${doneText}, ${errorsText}`;
  }
  return 'never scrubbed';
}

//// tree ////

// A tree node: { key, row, children, defaultOpen, detail }. key names it in the open
// state; row is what treeRowMarkup() draws: { state, icon, name, title, tag, sub, right,
// top } (markup, title the name's tooltip, top a row with a line over it); detail draws
// a disk's SMART data (or a backup drive's details) under its row, shaded with its row
// unless plain is true.

// The tree: each pool, each file system, then any drive the host read in neither; or,
// for a backup drive's view, its Backup node and its pool alone (backupDriveTree()).
function diskTree(status, backupPool = null) {
  if (backupPool !== null) {
    return backupDriveTree(status, backupPool);
  }
  const placedDisks = new Set();
  const nodes = [];
  status.pools.forEach(pool => {
    nodes.push(poolNode(status, pool, placedDisks));
  });
  status.filesystems.forEach(filesystem => {
    nodes.push(filesystemNode(status, filesystem, placedDisks));
  });
  const otherDisks = status.disks.filter(disk => !placedDisks.has(disk.key));
  if (otherDisks.length > 0) {
    nodes.push({
      key: 'other',
      row: {
        icon: 'fad fa-hdd',
        name: 'Other drives',
        sub: 'In no pool or file system'
      },
      children: otherDisks.map(disk => diskNode(status, disk, null)),
      defaultOpen: true
    });
  }
  return nodes;
}

// the drive the host read by its kernel name (sda), or null
function diskByName(status, diskName) {
  if (diskName === null) {
    return null;
  }
  const disk = status.disks.find(statusDisk => statusDisk.disk === diskName);
  return disk || null;
}

// A pool's node: its devices as zpool status nests them, then its datasets, the
// snapshots under the dataset they are of when it is one of the pool's (directly under
// the pool when the pool lists no datasets of its own).
function poolNode(status, pool, placedDisks) {
  const deviceNodes = [];
  // the last node drawn at each depth, so a deeper device goes under it
  const nodesByDepth = [];
  pool.devices.forEach(device => {
    const node = deviceNode(status, pool, device, placedDisks);
    const depth = Math.max(device.depth || 1, 1);
    nodesByDepth.length = depth;
    const parent = depth > 1 ? nodesByDepth[depth - 1] : null;
    if (parent) {
      parent.children.push(node);
    } else {
      deviceNodes.push(node);
    }
    nodesByDepth[depth] = node;
  });
  deviceNodes.forEach(node => finishVdevNode(node));
  let snapshots = null;
  if (snapshotsInPool(status, pool)) {
    snapshots = snapshotsNode(status);
  }
  const datasets = datasetsNode(status, pool, snapshots);
  if (datasets !== null) {
    deviceNodes.push(datasets);
  } else if (snapshots !== null) {
    deviceNodes.push(snapshots);
  }
  const usedShare = pool.cap === null ? 0 : pool.cap;
  return {
    key: `pool:${pool.name}`,
    row: {
      state: poolState(pool),
      icon: 'fad fa-database',
      name: escapeText(pool.name),
      tag: poolLayout(pool),
      sub: poolSubText(pool, status.updated),
      right: usageMarkup(pool.alloc, pool.size, usedShare),
      top: true
    },
    children: deviceNodes,
    defaultOpen: true
  };
}

// whether the dataset the host lists the snapshots of is the pool's or one of its own
function snapshotsInPool(status, pool) {
  const snapshotDataset = status.snapshots.dataset || '';
  return snapshotDataset === pool.name || snapshotDataset.startsWith(`${pool.name}/`);
}

// a pool's line under its name: its scan, then any errors zpool status reports
function poolSubText(pool, now) {
  let subText = escapeText(scanText(pool.scan, now));
  if (pool.health !== 'ONLINE') {
    subText = `<span class="disks__warn">${escapeText(pool.health)}</span> · ${subText}`;
  }
  if (pool.errors !== null && pool.errors !== NO_POOL_ERRORS) {
    subText = `${subText} · <span class="disks__warn">${escapeText(pool.errors)}</span>`;
  }
  return subText;
}

// a pool's layout from its first vdev, as its tag: 'ZFS MIRROR', 'ZFS RAIDZ1', or
// 'ZFS STRIPE' when its disks stand alone
function poolLayout(pool) {
  const topDevices = pool.devices.filter(device => device.depth === 1);
  const firstVdev = topDevices.find(device => VDEV_PATTERN.test(device.name));
  let layout = 'DISK';
  if (firstVdev) {
    layout = firstVdev.name.replace(/-\d+$/, '').toUpperCase();
  } else if (topDevices.length > 1) {
    layout = 'STRIPE';
  }
  return `ZFS ${layout}`;
}

// A pool device's node: its disk's node when the host read the drive, else a row of
// its own, which finishVdevNode() makes a vdev or group once its children are known.
function deviceNode(status, pool, device, placedDisks) {
  const disk = diskByName(status, device.disk);
  if (disk !== null) {
    placedDisks.add(disk.key);
    return diskNode(status, disk, device);
  }
  return {
    key: `device:${pool.name}:${device.name}`,
    device: device,
    row: {},
    children: [],
    defaultOpen: true
  };
}

// Fills in a device node's row, and its children's: a vdev or group with its disks
// under it, or a device the host has no SMART data for.
function finishVdevNode(node) {
  if (!node.device) {
    return;
  }
  node.children.forEach(child => finishVdevNode(child));
  const device = node.device;
  const stateMarkup = deviceStateMarkup(device.state);
  const isGroup = DEVICE_GROUPS.includes(device.name);
  const isVdev = VDEV_PATTERN.test(device.name);
  if (node.children.length === 0 && !isGroup && !isVdev) {
    let whyText = 'No SMART data';
    if (device.disk === null) {
      whyText = escapeText(device.note || 'Not found');
    }
    node.row = {
      state: device.state === 'ONLINE' ? 'ok' : 'warn',
      icon: 'fad fa-hdd',
      name: escapeText(deviceShortName(device.name)),
      sub: joinParts([whyText, zfsCountsText(device)]),
      right: stateMarkup
    };
    return;
  }
  if (isGroup) {
    node.row = {
      icon: 'fad fa-layer-group',
      name: escapeText(device.name),
      sub: `${node.children.length} devices`,
      right: ''
    };
    return;
  }
  const diskWord = node.children.length === 1 ? 'disk' : 'disks';
  node.row = {
    icon: 'fad fa-clone',
    name: escapeText(device.name),
    sub: joinParts([`${node.children.length} ${diskWord}`, zfsCountsText(device)]),
    right: stateMarkup
  };
}

// a device's state on the right, ONLINE in green and anything else in yellow
function deviceStateMarkup(state) {
  if (state === null) {
    return '';
  }
  const stateClass = state === 'ONLINE' ? 'disks__good' : 'disks__warn';
  return rightTwo(`<span class="${stateClass}">${escapeText(state)}</span>`, '');
}

// a device's error counts, an unknown one left out: 'read 0 · write 0 · cksum 0'
function zfsCountsText(device) {
  const counts = [['read', device.read], ['write', device.write], ['cksum', device.cksum]];
  const parts = counts.map(count => {
    if (!count[1]) {
      return '';
    }
    return `${count[0]} ${escapeText(count[1])}`;
  });
  return joinParts(parts);
}

// A pool's datasets under one node, closed to begin with, nested by name, with the
// snapshots node (or null) under the dataset it is of, or under this node when it is of
// the pool's own dataset: tank -> 1 dataset -> datastore -> 68 snapshots. Null for a
// pool with no dataset but its own.
function datasetsNode(status, pool, snapshots) {
  const poolDatasets = status.datasets.filter(dataset => dataset.name.startsWith(`${pool.name}/`));
  if (poolDatasets.length === 0) {
    return null;
  }
  const rootDataset = status.datasets.find(dataset => dataset.name === pool.name);
  const nodesByName = new Map();
  const topNodes = [];
  poolDatasets.forEach(dataset => {
    const node = datasetNode(dataset);
    nodesByName.set(dataset.name, node);
    const parentName = dataset.name.slice(0, dataset.name.lastIndexOf('/'));
    const parent = nodesByName.get(parentName);
    if (parent) {
      parent.children.push(node);
    } else {
      topNodes.push(node);
    }
  });
  if (snapshots !== null) {
    const snapshotOwner = nodesByName.get(status.snapshots.dataset);
    if (snapshotOwner) {
      snapshotOwner.children.push(snapshots);
    } else {
      topNodes.push(snapshots);
    }
  }
  let ratioText = '';
  if (rootDataset && hasReading(rootDataset.compressRatio)) {
    ratioText = `compressed ${rootDataset.compressRatio.toFixed(2)}x`;
  }
  const datasetWord = poolDatasets.length === 1 ? 'dataset' : 'datasets';
  let usedText = '';
  if (rootDataset) {
    usedText = rightSize(rootDataset.used, 'used');
  }
  return {
    key: `datasets:${pool.name}`,
    row: {
      icon: 'fad fa-folders',
      name: `${poolDatasets.length} ${datasetWord}`,
      sub: joinParts([escapeText(pool.name), ratioText]),
      right: usedText
    },
    children: topNodes,
    defaultOpen: false
  };
}

// a dataset's node: a file system's mountpoint, or a volume (a guest's disk)
function datasetNode(dataset) {
  const nameParts = dataset.name.split('/');
  const shortName = nameParts[nameParts.length - 1];
  let icon = 'fad fa-folder';
  let where = escapeText(dataset.mountpoint || '');
  if (dataset.type === 'volume') {
    icon = 'fad fa-compact-disc';
    where = 'volume';
  }
  let ratioText = '';
  if (hasReading(dataset.compressRatio)) {
    ratioText = `${dataset.compressRatio.toFixed(2)}x`;
  }
  let snapshotsText = '';
  if (hasReading(dataset.usedBySnapshots)) {
    snapshotsText = `${sizeText(dataset.usedBySnapshots)} snaps`;
  }
  let usedText = '';
  if (hasReading(dataset.used)) {
    usedText = sizeText(dataset.used);
  }
  let rightText = '';
  if (usedText !== '' || snapshotsText !== '') {
    rightText = rightTwo(usedText, snapshotsText);
  }
  return {
    key: `dataset:${dataset.name}`,
    row: {
      icon: icon,
      name: escapeText(shortName),
      sub: joinParts([where, ratioText]),
      right: rightText
    },
    children: [],
    defaultOpen: true
  };
}

// A file system's node (the scratch SSD's ext4), its disk under it.
function filesystemNode(status, filesystem, placedDisks) {
  const mountParts = filesystem.mount.split('/');
  const shortName = mountParts[mountParts.length - 1] || filesystem.mount;
  const children = [];
  const disk = diskByName(status, filesystem.disk);
  if (disk !== null) {
    placedDisks.add(disk.key);
    children.push(diskNode(status, disk, null));
  }
  let usedShare = 0;
  if (filesystem.size > 0) {
    usedShare = Math.round((filesystem.used / filesystem.size) * 100);
  }
  return {
    key: `fs:${filesystem.mount}`,
    row: {
      state: 'ok',
      icon: 'fad fa-hdd',
      name: escapeText(shortName),
      tag: escapeText(filesystem.type.toUpperCase()),
      sub: escapeText(`${filesystem.mount} · ${filesystem.source}`),
      right: usageMarkup(filesystem.used, filesystem.size, usedShare),
      top: true
    },
    children: children,
    defaultOpen: true
  };
}

// A drive's node, its SMART data under it once opened. device is its pool device, or
// null.
function diskNode(status, disk, device) {
  const health = diskHealth(disk, device);
  const model = disk.model || idNameModel(disk.key);
  // its size, then asleep, no answer or its age: '4 TB · 3 y 7 mo'
  let stateText = powerOnText(disk.hours);
  if (disk.power === 'standby') {
    stateText = 'asleep';
  } else if (disk.power === 'missing') {
    stateText = 'no answer';
  }
  const sub = joinParts([driveSizeText(disk.capacity), stateText]);
  let tempText = '';
  if (hasReading(disk.temp)) {
    tempText = fahrenheitText(disk.temp);
  }
  let noteText = 'no errors';
  if (health.notes.length > 0) {
    noteText = health.notes[0];
  } else if (disk.rotation === 0 && hasReading(disk.wearUsed)) {
    noteText = `${disk.wearUsed}% worn`;
  }
  let noteClass = '';
  if (health.state === 'warn') {
    noteClass = 'disks__warn';
  }
  if (health.state === 'fail') {
    noteClass = 'disks__fail';
  }
  return {
    key: `disk:${disk.key}`,
    row: {
      state: health.state,
      icon: disk.rotation === 0 ? 'fad fa-microchip' : 'fad fa-hdd',
      name: escapeText(model),
      title: escapeText(model),
      sub: sub,
      right: rightTwo(tempText, escapeText(noteText), noteClass)
    },
    children: [],
    defaultOpen: false,
    detail: disksWin => diskDetailMarkup(disksWin, status, disk, device)
  };
}

//// tree markup ////

// the right column's size over a thin bar: '2.5 TB / 3.6 TB' over a bar 68% full
function usageMarkup(used, size, usedShare) {
  if (used === null || size === null) {
    return '';
  }
  return `<span class="disks__right-top">${sizeText(used)} / ${sizeText(size)}</span>` +
    `<span class="disks__minibar"><span style="width: ${usedShare}%"></span></span>`;
}

// the right column's two lines, the lower one empty to leave it out
function rightTwo(top, bottom, bottomClass = '') {
  return `<span class="disks__right-top">${top}</span>` +
    `<span class="disks__right-sub ${bottomClass}">${bottom}</span>`;
}

// the LAN Scanner's and VMs window's indicator: green, a yellow !, a red ✕, a grey ring
function indicatorMarkup(state) {
  const insides = {
    ok: '',
    warn: '<i class="fas fa-exclamation"></i>',
    fail: '<i class="fas fa-times"></i>',
    off: ''
  };
  return `<span class="disks__ind disks__ind--${state}">${insides[state]}</span>`;
}

// A row's line under its name, each part between its ' · ' kept whole, so a line too
// long for the row breaks between parts (a part longer than the line breaks inside):
// subPartsMarkup('4 TB · 3 y 7 mo')
// -> '<span class="disks__part">4 TB</span> · <span class="disks__part">3 y 7 mo</span>'
function subPartsMarkup(sub) {
  const parts = sub.split(' · ');
  const partsMarkup = parts.map(part => `<span class="disks__part">${part}</span>`);
  return partsMarkup.join(' · ');
}

// the tree's lines for a row: one per level above it, from a string of │ ├ └ and spaces
function guidesMarkup(guides) {
  const guideKinds = { '│': 'pipe', '├': 'tee', '└': 'end', ' ': 'blank' };
  let markup = '';
  for (const guide of guides) {
    markup += `<span class="disks__guide disks__guide--${guideKinds[guide]}"></span>`;
  }
  return markup;
}

// Whether a node is open: its default, turned over when it was pressed (disksWin.turned);
// every node while the window measures its width (allOpen).
function nodeOpen(disksWin, node) {
  if (disksWin.allOpen) {
    return true;
  }
  const turned = disksWin.turned.has(node.key);
  return node.defaultOpen !== turned;
}

// One row of the tree. A row that opens (children or a detail) is a button whose id
// numbers its node in disksWin.toggles, with a turn arrow before it; a row with a state
// has its indicator; a row with neither starts at its icon.
function treeRowMarkup(disksWin, node, guides) {
  const row = node.row;
  const opens = node.children.length > 0 || Boolean(node.detail);
  let caret = '';
  let rowClass = 'disks__row';
  if (row.top) {
    rowClass = `${rowClass} disks__row--top`;
  }
  if (opens) {
    const open = nodeOpen(disksWin, node);
    const caretIcon = open ? 'fa-caret-down' : 'fa-caret-right';
    caret = `<span class="disks__caret"><i class="fas ${caretIcon}"></i></span>`;
    if (open && node.detail && !node.plain) {
      rowClass = `${rowClass} is-open`;
    }
  }
  let indicator = '';
  if (row.state) {
    indicator = indicatorMarkup(row.state);
  }
  let tag = '';
  if (row.tag) {
    tag = `<span class="disks__tag">${row.tag}</span>`;
  }
  let titleAttribute = '';
  if (row.title) {
    titleAttribute = ` title="${row.title}"`;
  }
  let right = '';
  if (row.right) {
    right = `<span class="disks__right">${row.right}</span>`;
  }
  const cellInside = `
        ${caret}${indicator}
        <i class="${row.icon} disks__icon"></i>
        <span class="disks__text">
          <span class="disks__name"${titleAttribute}>${row.name}${tag}</span>
          <span class="disks__sub">${subPartsMarkup(row.sub || '')}</span>
        </span>
        ${right}`;
  let cell = `<div class="disks__cell">${cellInside}</div>`;
  if (opens) {
    const toggleIndex = disksWin.toggles.length;
    disksWin.toggles.push(node.key);
    cell = `<button class="disks__cell disks__cell--opens" id="disks__row-${toggleIndex}">${cellInside}</button>`;
  }
  return `<div class="${rowClass}">${guidesMarkup(guides)}${cell}</div>`;
}

// Draws nodes and, for the open ones, their detail and children. prefix holds the lines
// the levels above draw past these rows; top nodes have none.
function treeMarkup(disksWin, nodes, prefix, isTop) {
  let markup = '';
  nodes.forEach((node, index) => {
    const last = index === nodes.length - 1;
    let guides = '';
    let childPrefix = '';
    if (!isTop) {
      guides = `${prefix}${last ? '└' : '├'}`;
      childPrefix = `${prefix}${last ? ' ' : '│'}`;
    }
    markup += treeRowMarkup(disksWin, node, guides);
    if (!nodeOpen(disksWin, node)) {
      return;
    }
    if (node.detail) {
      markup += `
        <div class="disks__row disks__row--detail">
          ${guidesMarkup(childPrefix)}
          <div class="${node.plain ? 'disks__detail disks__detail--plain' : 'disks__detail'}">${node.detail(disksWin)}</div>
        </div>`;
    }
    markup += treeMarkup(disksWin, node.children, childPrefix, false);
  });
  return markup;
}

//// disk detail ////

// an error count, in yellow when over 0, or nothing when unknown:
// 8 -> '<span class="disks__warn">8</span>', 0 -> '0'
function countMarkup(count, warnClass = 'disks__warn') {
  if (count === null) {
    return '';
  }
  if (count > 0) {
    return `<span class="${warnClass}">${countText(count)}</span>`;
  }
  return countText(count);
}

// the newest self-test: its day (worked out from the power-on hours it ran at) and how
// it went: 'Dec 2 passed', or nothing without one
function selfTestMarkup(disk, now) {
  const lastTest = disk.lastTest;
  if (lastTest === null) {
    return '';
  }
  let testDay = '';
  if (hasReading(lastTest.hours) && hasReading(disk.hours)) {
    const hoursAgo = disk.hours - lastTest.hours;
    const testTime = new Date(now - hoursAgo * HOUR_MS);
    testDay = `${dayText(testTime)} `;
  }
  if (lastTest.passed === true) {
    return `<span class="disks__good">${testDay}passed</span>`;
  }
  if (lastTest.passed === false) {
    return `<span class="disks__fail">${testDay}${escapeText(lastTest.status || 'failed')}</span>`;
  }
  if (!lastTest.status) {
    return '';
  }
  return `${testDay}${escapeText(lastTest.status)}`;
}

// A drive's SMART data, under its row: its serial and firmware, then its health as name
// and value pairs, two to a line where they fit, then every attribute, a press away.
function diskDetailMarkup(disksWin, status, disk, device) {
  const head = `
    <div class="disks__detail-head">
      <span>${escapeText(disk.serial || idNameSerial(disk.key))}</span>
      <span>${escapeText(disk.firmware || '')}</span>
    </div>`;
  if (disk.power === 'standby') {
    return `${head}<div class="disks__detail-note">Asleep: its SMART data is read once it spins up.</div>`;
  }
  if (disk.power === 'missing') {
    return `${head}<div class="disks__detail-note">The drive did not answer smartctl.</div>`;
  }
  const cells = detailCells(status, disk, device);
  return `${head}${pairsMarkup(cells)}${attributesMarkup(disksWin, disk)}`;
}

// A detail's name and value pairs, two to a line where they fit, a pair given true third
// on a line of its own; a pair whose value is '' (unknown, or a reading of 0) is left
// out: pairsMarkup([['SMART', 'PASSED'], ['Mount point', '/mnt/extbkps/hdd4tb-03', true]])
function pairsMarkup(cells) {
  const shownCells = cells.filter(cell => cell[1] !== '');
  const cellsMarkup = shownCells.map(cell => {
    const pairClass = cell[2] ? 'disks__pair disks__pair--wide' : 'disks__pair';
    return `<div class="${pairClass}"><span class="disks__dt">${cell[0]}</span><span class="disks__dd">${cell[1]}</span></div>`;
  }).join('');
  return `<div class="disks__grid">${cellsMarkup}</div>`;
}

// An attribute's name and raw value as the table shows them: the name with spaces for
// its _, and a temperature attribute's raw °C readings in °F, its name without its unit.
// attributeShown({ name: 'Temperature_Celsius', raw: '39 (Min/Max 18/49)' })
// -> { name: 'Temperature', raw: '102 °F (Min/Max 64/120)' }
// attributeShown({ name: 'Temperature_Celsius', raw: '44 (0 8 0 0 0)' })
// -> { name: 'Temperature', raw: '111 °F' }
function attributeShown(attribute) {
  const name = attribute.name.replace(/_/g, ' ');
  const raw = attribute.raw || '';
  const isTemperature = TEMPERATURE_ATTRIBUTE_PATTERN.test(attribute.name);
  const rawMatch = TEMPERATURE_RAW_PATTERN.exec(raw);
  if (!isTemperature || !rawMatch) {
    return { name: name, raw: raw };
  }
  let rawShown = fahrenheitText(Number(rawMatch[1]));
  if (rawMatch[2] !== undefined) {
    const lowest = fahrenheit(Number(rawMatch[2]));
    const highest = fahrenheit(Number(rawMatch[3]));
    rawShown = `${rawShown} (Min/Max ${lowest}/${highest})`;
  }
  return { name: name.replace(TEMPERATURE_UNIT_PATTERN, ''), raw: rawShown };
}

// a drive's detail cells, [name, value markup] each, a value of '' (unknown, or a
// reading of 0) left out by the caller
function detailCells(status, disk, device) {
  let smartMarkup = '';
  if (disk.smart === 'PASSED') {
    smartMarkup = '<span class="disks__good">PASSED</span>';
  }
  if (disk.smart === 'FAILED') {
    smartMarkup = '<span class="disks__fail">FAILED</span>';
  }
  let tempMarkup = '';
  if (hasReading(disk.temp)) {
    tempMarkup = fahrenheitText(disk.temp);
  }
  let hoursMarkup = '';
  if (hasReading(disk.hours)) {
    hoursMarkup = `${countText(disk.hours)} h`;
  }
  const cells = [
    ['SMART', smartMarkup],
    ['Temperature', tempMarkup],
    ['Powered on', hoursMarkup],
    ['Power cycles', readingCountText(disk.powerCycles)],
    ['Reallocated', countMarkup(disk.reallocated)],
    ['Pending', countMarkup(disk.pending, 'disks__fail')],
    ['Uncorrectable', countMarkup(disk.uncorrectable, 'disks__fail')],
    ['CRC errors', countMarkup(disk.crc)]
  ];
  if (disk.rotation === 0) {
    let wearMarkup = '';
    if (hasReading(disk.wearUsed)) {
      wearMarkup = `${disk.wearUsed}%`;
    }
    cells.push(['Wear', wearMarkup]);
  } else {
    cells.push(['Load cycles', readingCountText(disk.loadCycles)]);
  }
  cells.push(['Error log', countMarkup(disk.errorCount)]);
  cells.push(['Self-test', selfTestMarkup(disk, status.updated)]);
  if (device !== null && device.read && device.write && device.cksum) {
    const zfsMarkup = `${escapeText(device.read)} / ${escapeText(device.write)} / ${escapeText(device.cksum)}`;
    const zfsClass = zfsErrorCount(device) > 0 ? 'disks__warn' : '';
    cells.push(['ZFS errors', `<span class="${zfsClass}">${zfsMarkup}</span>`]);
  }
  return cells;
}

// A drive's attributes: a button that shows them, then, once pressed, one row each
// (id, name, value, worst, threshold, raw), a failing one in red.
function attributesMarkup(disksWin, disk) {
  if (disk.attributes.length === 0) {
    return '';
  }
  const attributesKey = `attributes:${disk.key}`;
  const shown = disksWin.allOpen || disksWin.turned.has(attributesKey);
  const toggleIndex = disksWin.toggles.length;
  disksWin.toggles.push(attributesKey);
  const caretIcon = shown ? 'fa-caret-down' : 'fa-caret-right';
  const toggle = `
    <button class="disks__attrs" id="disks__row-${toggleIndex}">
      <i class="fas ${caretIcon}"></i> All ${disk.attributes.length} attributes
    </button>`;
  if (!shown) {
    return toggle;
  }
  const rows = disk.attributes.map(attribute => {
    const rowClass = attribute.failed ? 'disks__fail' : '';
    const shown = attributeShown(attribute);
    return `
      <tr class="${rowClass}">
        <td>${countText(attribute.id)}</td>
        <td class="disks__attr-name">${escapeText(shown.name)}</td>
        <td>${countText(attribute.value)}</td>
        <td>${countText(attribute.worst)}</td>
        <td>${countText(attribute.thresh)}</td>
        <td class="disks__attr-raw">${escapeText(shown.raw)}</td>
      </tr>`;
  }).join('');
  return `${toggle}
    <table class="disks__attr-table">
      <thead><tr><th>ID</th><th>Name</th><th>Val</th><th>Worst</th><th>Thr</th><th>Raw</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>`;
}

//// backup drive ////

// A backup drive's tree: its pool, the Backup node first under it, then its devices with
// each of its disks open to its SMART data; a pool the host does not list (detached
// meanwhile) is a row saying so, under the Backup node.
// backupPool: the backup wizard's pool, { name, lastBackup, shares, free, size }
function backupDriveTree(status, backupPool) {
  const backupNode = backupDriveNode(status, backupPool);
  const pool = status.pools.find(statusPool => statusPool.name === backupPool.name);
  if (pool === undefined) {
    backupNode.row.top = true;
    const nodes = [backupNode];
    nodes.push({
      key: `absent:${backupPool.name}`,
      row: {
        state: 'off',
        icon: 'fad fa-database',
        name: escapeText(backupPool.name),
        sub: 'Not imported: unlock the drive to read it',
        top: true
      },
      children: [],
      defaultOpen: false
    });
    return nodes;
  }
  const node = poolNode(status, pool, new Set());
  openDiskNodes(node);
  node.children.unshift(backupNode);
  return [node];
}

// Opens every disk node under a node to begin with, so its SMART data shows at once, and
// draws every open row and detail unshaded (plain): in the backup drive's narrower window
// a drive's attribute table is wider than the list, and the shading stopped at its edge.
function openDiskNodes(node) {
  if (node.key.startsWith('disk:')) {
    node.defaultOpen = true;
  }
  node.plain = true;
  node.children.forEach(child => openDiskNodes(child));
}

// A backup pool's last backup as a date, or null for 'never' or one that does not read:
// '2026-11-20 15:12' -> Date
function lastBackupDate(lastBackup) {
  if (!lastBackup || lastBackup === 'never') {
    return null;
  }
  const when = new Date(lastBackup.replace(' ', 'T'));
  if (Number.isNaN(when.getTime())) {
    return null;
  }
  return when;
}

// A backup pool's space in bytes, from its own dataset (what ZFS has left for its
// datasets and that plus what they use, as the backup wizard shows it), else as the
// wizard last read it, or null: { free, used, size, freeShare, usedShare }
function backupSpace(status, backupPool) {
  const rootDataset = status.datasets.find(dataset => dataset.name === backupPool.name);
  let free = backupPool.free;
  let size = backupPool.size;
  if (rootDataset !== undefined && rootDataset.avail !== null && rootDataset.used !== null) {
    free = rootDataset.avail;
    size = rootDataset.used - -rootDataset.avail;
  }
  if (typeof free !== 'number' || typeof size !== 'number' || size <= 0) {
    return null;
  }
  const used = size - free;
  const freeShare = free / size;
  const usedFraction = used / size;
  const usedShare = usedFraction * 100;
  return { free: free, used: used, size: size, freeShare: freeShare, usedShare: usedShare };
}

// the right column's free space over a thin bar of the space in use, both yellow while
// less than LOW_SPACE_FRACTION is free: '1.2 TB free' over a bar 67% full
function freeSpaceMarkup(space) {
  if (space === null) {
    return '';
  }
  let lowClass = '';
  if (space.freeShare < LOW_SPACE_FRACTION) {
    lowClass = ' disks__low';
  }
  return `<span class="disks__right-top${lowClass}">${sizeText(space.free)} free</span>` +
    `<span class="disks__minibar${lowClass}"><span style="width: ${space.usedShare.toFixed(1)}%"></span></span>`;
}

// The backup drive's own node, first in its view: when it was last backed up and its
// free space, its details open under it.
function backupDriveNode(status, backupPool) {
  const lastBackup = lastBackupDate(backupPool.lastBackup);
  const space = backupSpace(status, backupPool);
  let lastText = 'Never backed up';
  if (lastBackup !== null) {
    lastText = `Backed up ${whenText(lastBackup, status.updated)}`;
  }
  return {
    key: 'backup',
    row: {
      icon: BACKUP_ICON,
      name: 'Backup',
      sub: lastText,
      right: freeSpaceMarkup(space)
    },
    children: [],
    defaultOpen: true,
    // its details open with no shading, as every row of the backup drive's view
    plain: true,
    detail: () => backupDetailMarkup(status, backupPool, lastBackup, space)
  };
}

// The backup drive's details: its last backup, its space, where its backups are mounted,
// the shares it gets, and its pool's health, scrub and errors.
function backupDetailMarkup(status, backupPool, lastBackup, space) {
  const pool = status.pools.find(statusPool => statusPool.name === backupPool.name);
  const datasetName = `${backupPool.name}/${BACKUP_DATASET}`;
  const dataset = status.datasets.find(statusDataset => statusDataset.name === datasetName);
  let lastMarkup = 'Never';
  if (lastBackup !== null) {
    lastMarkup = `${whenText(lastBackup, status.updated)} · ${ageText(lastBackup, status.updated)}`;
  }
  let freeMarkup = '';
  let sizeMarkup = '';
  if (space !== null) {
    const freePercent = Math.round(space.freeShare * 100);
    freeMarkup = `${sizeText(space.free)} (${freePercent}%)`;
    if (space.freeShare < LOW_SPACE_FRACTION) {
      freeMarkup = `<span class="disks__warn">${freeMarkup}</span>`;
    }
    sizeMarkup = sizeText(space.size);
  }
  let mountMarkup = '<span class="disks__warn">not mounted</span>';
  if (dataset !== undefined && dataset.mountpoint) {
    mountMarkup = escapeText(dataset.mountpoint);
  }
  const shares = backupPool.shares || [];
  let healthMarkup = '';
  let scrubMarkup = '';
  let errorsMarkup = '';
  if (pool !== undefined) {
    const healthClass = pool.health === 'ONLINE' ? 'disks__good' : 'disks__warn';
    healthMarkup = `<span class="${healthClass}">${escapeText(pool.health)}</span>`;
    scrubMarkup = escapeText(scanText(pool.scan, status.updated));
    if (pool.errors !== null) {
      const errorsClass = pool.errors === NO_POOL_ERRORS ? '' : 'disks__warn';
      errorsMarkup = `<span class="${errorsClass}">${escapeText(pool.errors)}</span>`;
    }
  }
  const cells = [
    ['Last backup', lastMarkup, true],
    ['Shares', escapeText(shares.join(' · ')), true],
    ['Free', freeMarkup],
    ['Size', sizeMarkup],
    ['ZFS health', healthMarkup],
    ['Mount point', mountMarkup, true],
    ['Scrub', scrubMarkup, true],
    ['Data errors', errorsMarkup, true]
  ];
  return `
    <div class="disks__detail-head">
      <span>${escapeText(backupPool.name)}</span>
      <span>${escapeText(datasetName)}</span>
    </div>
    ${pairsMarkup(cells)}`;
}

// the drives a view draws, counted for the loading gauge: a backup drive's view its
// pool's disks, the Disks window every drive the host found
function drawnDiskCount(disksWin) {
  const status = disksWin.status;
  if (disksWin.backupPool === null) {
    return status.disks.length;
  }
  const pool = status.pools.find(statusPool => statusPool.name === disksWin.backupPool.name);
  if (pool === undefined) {
    return 0;
  }
  const poolDisks = pool.devices.filter(device => diskByName(status, device.disk) !== null);
  return poolDisks.length;
}

//// snapshots ////

// a snapshot's label, from zfs-auto-snapshot's name: 'zfs-auto-snap_daily-2026-12-04-0625'
// -> 'daily'; any other snapshot -> OTHER_LABEL
function snapshotLabel(snapshot) {
  const labelMatch = AUTO_SNAPSHOT_PATTERN.exec(snapshot.name);
  if (labelMatch === null) {
    return OTHER_LABEL;
  }
  return labelMatch[1];
}

// a label's name: 'hourly' -> 'Hourly'
function labelName(label) {
  if (SNAPSHOT_LABELS[label]) {
    return SNAPSHOT_LABELS[label].name;
  }
  if (label === OTHER_LABEL) {
    return OTHER_LABEL_NAME;
  }
  return label.charAt(0).toUpperCase() + label.slice(1);
}

// The snapshots by label, in the tree's order, each list oldest first:
// [{ label: 'hourly', snapshots: [...] }, ...]
function snapshotGroups(snapshots) {
  const byLabel = new Map();
  snapshots.list.forEach(snapshot => {
    const label = snapshotLabel(snapshot);
    if (!byLabel.has(label)) {
      byLabel.set(label, []);
    }
    byLabel.get(label).push(snapshot);
  });
  const knownLabels = Object.keys(SNAPSHOT_LABELS).filter(label => byLabel.has(label));
  const otherLabels = [...byLabel.keys()]
    .filter(label => !SNAPSHOT_LABELS[label] && label !== OTHER_LABEL)
    .sort();
  const orderedLabels = knownLabels.concat(otherLabels);
  if (byLabel.has(OTHER_LABEL)) {
    orderedLabels.push(OTHER_LABEL);
  }
  return orderedLabels.map(label => ({ label: label, snapshots: byLabel.get(label) }));
}

// the space snapshots hold, added up
function usedSum(snapshots) {
  let total = 0;
  snapshots.forEach(snapshot => {
    total += snapshot.used || 0;
  });
  return total;
}

// a time moved on by steps of a label's period: { hours: 1 } x 3 -> 3 hours later
function addPeriods(when, every, count) {
  const moved = new Date(when);
  if (every.minutes) {
    moved.setMinutes(moved.getMinutes() - -every.minutes * count);
  }
  if (every.hours) {
    moved.setHours(moved.getHours() - -every.hours * count);
  }
  if (every.days) {
    moved.setDate(moved.getDate() - -every.days * count);
  }
  if (every.months) {
    moved.setMonth(moved.getMonth() - -every.months * count);
  }
  return moved;
}

// When a snapshot rolls off: zfs-auto-snapshot removes it once keep newer ones of its
// label exist, so the (keep - newer)th snapshot after the label's newest takes its
// place, one period apart. null for a label it does not keep a count of.
function rollsOff(snapshots, group, snapshot) {
  const keep = snapshots.keep[group.label];
  const labelSpec = SNAPSHOT_LABELS[group.label];
  if (!keep || !labelSpec) {
    return null;
  }
  const newest = group.snapshots[group.snapshots.length - 1];
  const position = group.snapshots.indexOf(snapshot);
  const newerCount = group.snapshots.length - 1 - position;
  const snapshotsToCome = Math.max(keep - newerCount, 1);
  return addPeriods(newest.created, labelSpec.every, snapshotsToCome);
}

// a time, with the clock for a label taken more than once a day: 'Nov 12', 'Dec 11 15:17'
function labelTimeText(label, when) {
  if (label === 'hourly' || label === 'frequent') {
    return `${dayText(when)} ${clockText(when)}`;
  }
  return dayText(when);
}

// The dataset's snapshots under one node, which datasetsNode() places under that
// dataset, closed to begin with, one node per label under it; null when it has none.
function snapshotsNode(status) {
  const snapshots = status.snapshots;
  if (snapshots.list.length === 0) {
    return null;
  }
  const now = status.updated;
  const dataset = status.datasets.find(statusDataset => statusDataset.name === snapshots.dataset);
  let heldSize = usedSum(snapshots.list);
  if (dataset && dataset.usedBySnapshots !== null) {
    heldSize = dataset.usedBySnapshots;
  }
  const newest = new Date(snapshots.list[snapshots.list.length - 1].created);
  const snapshotWord = snapshots.list.length === 1 ? 'snapshot' : 'snapshots';
  const groups = snapshotGroups(snapshots);
  return {
    key: `snapshots:${snapshots.dataset}`,
    row: {
      icon: 'fad fa-history',
      name: `${snapshots.list.length} ${snapshotWord}`,
      sub: `${escapeText(snapshots.dataset || '')} · newest ${ageText(newest, now)}`,
      right: rightSize(heldSize, '')
    },
    children: groups.map(group => snapshotGroupNode(snapshots, group, now)),
    defaultOpen: false
  };
}

// A label's node, closed to begin with: how many it keeps and since when, its snapshots
// under it newest first.
// '24 of 24 kept · since Dec 11 15:17'
function snapshotGroupNode(snapshots, group, now) {
  const keep = snapshots.keep[group.label];
  const count = group.snapshots.length;
  let keptText = `${count}`;
  if (keep) {
    keptText = `${count} of ${keep} kept`;
  }
  const oldest = new Date(group.snapshots[0].created);
  const newestFirst = group.snapshots.slice().reverse();
  return {
    key: `snapshots-label:${group.label}`,
    row: {
      icon: 'fad fa-layer-group',
      name: escapeText(labelName(group.label)),
      sub: `${keptText} · since ${labelTimeText(group.label, oldest)}`,
      right: rightSize(usedSum(group.snapshots), '')
    },
    children: newestFirst.map(snapshot => snapshotNode(snapshots, group, snapshot, now)),
    defaultOpen: false
  };
}

// A snapshot's right column: the space it alone holds over the space it refers to, each
// left out when unknown or 0: '1.2 GB' over 'refers 2.1 TB'
function snapshotSizesMarkup(snapshot) {
  let usedText = '';
  if (hasReading(snapshot.used)) {
    usedText = sizeText(snapshot.used);
  }
  let referText = '';
  if (hasReading(snapshot.refer)) {
    referText = `refers ${sizeText(snapshot.refer)}`;
  }
  if (usedText === '' && referText === '') {
    return '';
  }
  return rightTwo(usedText, referText);
}

// A snapshot's row: when it was taken, how long ago and when it rolls off, the space it
// alone holds and the space it refers to; its full name is the tooltip.
// 'Sat Dec 12 14:17' over '4 h ago · rolls-off tomorrow 14:17'
function snapshotNode(snapshots, group, snapshot, now) {
  const taken = new Date(snapshot.created);
  let name = `${longDayText(taken)} ${clockText(taken)}`;
  let sub = ageText(taken, now);
  if (group.label === OTHER_LABEL) {
    name = escapeText(snapshot.name);
    sub = `${longDayText(taken)} ${clockText(taken)} · ${sub}`;
  }
  const rollOffTime = rollsOff(snapshots, group, snapshot);
  if (rollOffTime !== null) {
    let rollOffText = longDayText(rollOffTime);
    if (rollOffTime - now < DAY_MS * 2) {
      rollOffText = whenText(rollOffTime, now);
    }
    sub = `${sub} · rolls-off ${rollOffText}`;
  }
  return {
    key: `snapshot:${snapshot.name}`,
    row: {
      icon: 'fad fa-clock',
      name: name,
      title: escapeText(snapshot.name),
      sub: sub,
      right: snapshotSizesMarkup(snapshot)
    },
    children: [],
    defaultOpen: false
  };
}

//// window ////

// Opens the window and reads the disks. actions.onBack is its Back (server.js: the
// options window's main panel), actions.onClose runs after its Close, and
// actions.backupPool makes it one backup drive's view (backup.js: the wizard's pool,
// { name, lastBackup, shares, free, size }), and actions.frame gives it a fixed size in
// px, { width, height }, which it keeps throughout, its loading gauge included:
// openDisksWindow({ onBack }), openDisksWindow({ backupPool, frame, onBack, onClose })
export function openDisksWindow(actions = {}) {
  if (App.disksWindow) {
    return;
  }
  removeDropdowns();
  const backupPool = actions.backupPool || null;
  let titleMarkup = windowTitleTemplate({ icon: WINDOW_ICON, text: WINDOW_TITLE });
  if (backupPool !== null) {
    titleMarkup = windowTitleTemplate({ icon: WINDOW_ICON, text: `${BACKUP_TITLE} ${backupPool.name}` });
  }
  const win = promptWindow(WINDOW_ID, `
    ${titleMarkup}
    ${loadGaugeTemplate('disks__gauge')}
    <div class="disks__list scroll-bar-style" id="${LIST_ID}"></div>
    <div class="disks__actions">
      ${closeButtonTemplate({ buttonId: 'disks__close', onClose: () => closeFromButton(actions.onClose), buttonClass: 'disks__action' })}
      ${gridButtonTemplate({ buttonId: 'disks__back', icon: 'fad fa-arrow-left', buttonClass: 'disks__action' })}
      ${gridButtonTemplate({
        buttonId: 'disks__refresh',
        icon: 'fad fa-sync-alt',
        buttonClass: 'disks__action',
        ...REFRESH_BUTTON,
        iconSpinner: true
      })}
    </div>
  `);
  const disksWin = {
    win: win,
    onBack: actions.onBack,
    // the backup drive this view shows, or null for the Disks window
    backupPool: backupPool,
    // the size the opener gave the window, or null to fit it to its widest row
    frame: actions.frame || null,
    list: document.getElementById(LIST_ID),
    // the loading gauge, in the window's place until the first read lands
    gauge: null,
    refreshText: document.getElementById(REFRESH_BUTTON.textId),
    refreshSpinner: document.getElementById(REFRESH_BUTTON.spinnerId),
    // the last status read, or null
    status: null,
    reading: false,
    // the nodes pressed open or shut, against their default (nodeOpen())
    turned: new Set(),
    // what each opening row's button toggles, by the number in its id, filled as drawn
    toggles: [],
    closed: false
  };
  App.disksWindow = disksWin;
  if (disksWin.frame !== null) {
    win.classList.add(FRAMED_CLASS);
    win.style.width = `${disksWin.frame.width}px`;
    win.style.minWidth = '0';
    win.style.height = `${disksWin.frame.height}px`;
  }
  disksWin.gauge = new LoadGauge({
    win: win,
    gaugeId: 'disks__gauge',
    parts: [disksWin.list],
    states: LOAD_STATES,
    expectedMs: LOAD_EXPECTED_MS,
    slowMs: LOAD_SLOW_MS,
    keepSize: disksWin.frame !== null
  });
  onButtons(win, button => pressButton(disksWin, button));
  readStatus(disksWin);
}

// Close: closes the window, then runs onClose when the opener gave one (the backup
// wizard closes with its drive's view).
function closeFromButton(onClose) {
  closeDisksWindow();
  if (onClose) {
    onClose();
  }
}

// Closes the window; a read under way lands nowhere.
export function closeDisksWindow() {
  const disksWin = App.disksWindow;
  if (!disksWin) {
    return;
  }
  App.disksWindow = null;
  disksWin.closed = true;
  disksWin.gauge.destroy();
  disksWin.win.remove();
}

// Reads the status and draws it, Refresh's spinner turning meanwhile; a press while it
// reads joins that read. Until a read lands the gauge follows it. A failed read is
// reported and leaves what was drawn.
async function readStatus(disksWin) {
  if (disksWin.reading) {
    return;
  }
  disksWin.reading = true;
  showSpinner(disksWin.refreshText, disksWin.refreshSpinner, true);
  if (disksWin.status === null) {
    disksWin.gauge.start();
  }
  try {
    disksWin.status = await requestStatus();
  } catch (error) {
    if (!disksWin.closed) {
      reportError('reading the disks', error);
    }
  }
  disksWin.reading = false;
  if (disksWin.closed) {
    return;
  }
  showSpinner(disksWin.refreshText, disksWin.refreshSpinner, false);
  drawGaugeAfterRead(disksWin);
  if (!disksWin.gauge.shown) {
    fitWindowWidth(disksWin);
  }
  drawWindow(disksWin);
}

// Widens the window to its widest row, measured with every node open so that opening one
// never resizes it: at least its own width and at most the screen's (both in disks.css),
// where a row's text wraps. Measured again after each read, as the rows'
// text changes with it; the width is kept even, so the centred window sits on whole
// pixels. A window given its size (disksWin.frame) keeps it.
function fitWindowWidth(disksWin) {
  if (disksWin.status === null || disksWin.frame !== null) {
    return;
  }
  const measureState = { allOpen: true, turned: new Set(), toggles: [] };
  const measurer = document.createElement('div');
  measurer.className = 'disks__list disks__measure scroll-bar-style';
  measurer.innerHTML = treeMarkup(measureState, diskTree(disksWin.status, disksWin.backupPool), '', true);
  disksWin.win.append(measurer);
  const listWidth = measurer.getBoundingClientRect().width;
  measurer.remove();
  const winStyle = getComputedStyle(disksWin.win);
  const borderWidth = disksWin.win.offsetWidth - disksWin.win.clientWidth;
  const paddingWidth = parseFloat(winStyle.paddingLeft) - -parseFloat(winStyle.paddingRight);
  const neededWidth = Math.ceil(listWidth - -paddingWidth - -borderWidth);
  const evenWidth = neededWidth - -(neededWidth % 2);
  disksWin.win.style.width = `${evenWidth}px`;
}

//// loading gauge ////

// After a read, while the gauge shows: no answer (Refresh tries again), or the drives
// drawing, which then take its place, the window then fitted to its widest row.
function drawGaugeAfterRead(disksWin) {
  const status = disksWin.status;
  if (status === null) {
    disksWin.gauge.show('offline');
    return;
  }
  disksWin.gauge.finish('drawing', { count: drawnDiskCount(disksWin) }, () => {
    if (!disksWin.closed) {
      fitWindowWidth(disksWin);
    }
  });
}

//// drawing ////

// Draws the tree into the list, keeping its scroll; nothing until a read has landed.
function drawWindow(disksWin) {
  const status = disksWin.status;
  if (status === null) {
    return;
  }
  disksWin.toggles = [];
  const scrollTop = disksWin.list.scrollTop;
  disksWin.list.innerHTML = treeMarkup(disksWin, diskTree(status, disksWin.backupPool), '', true);
  disksWin.list.scrollTop = scrollTop;
}

// One handler for the window's buttons: a row opens or shuts, Back and Refresh.
function pressButton(disksWin, button) {
  const buttonId = button.id;
  if (buttonId.startsWith('disks__row-')) {
    const toggleIndex = Number(buttonId.slice('disks__row-'.length));
    const toggledKey = disksWin.toggles[toggleIndex];
    if (disksWin.turned.has(toggledKey)) {
      disksWin.turned.delete(toggledKey);
    } else {
      disksWin.turned.add(toggledKey);
    }
    drawWindow(disksWin);
    return;
  }
  switch (buttonId) {
    case 'disks__back':
      closeDisksWindow();
      if (disksWin.onBack) {
        disksWin.onBack();
      }
      break;
    case 'disks__refresh':
      readStatus(disksWin);
      break;
  }
}
