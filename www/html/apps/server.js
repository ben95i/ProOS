// Automate - Server window (server page only): the options window and its panels,
// opened by the Server button. The main panel's Archive menu attaches the Archive (its
// password asked for first) and detaches it, each followed step by step in the server
// windows' loading gauge over the options window; the host's steps stream through
// /api/svrcmd. Also the panels the main panel opens: the LAN Scanner and upload panels.
// The main panel's Status button opens the Status window (the Proxmox host's state), its
// Backup button the backup wizard, its VMs button the VMs window, its Disks button the
// Disks window and its Battery button the UPS window.

import { classDisplay, setDisplayById, onDemandModule } from '../core/utils.js';
import { apiURL, readEventStream } from '../core/api.js';
import { writeFile, reportFileFailure } from '../core/files.js';
import { registerListeners, gridButtonTemplate, closeButtonTemplate,
  dropdownButtonTemplate, textBoxTemplate, windowTitleTemplate,
  setWindowTitle } from '../core/buttons.js';
import { removeDropdowns, openDropdown } from '../core/dropdowns.js';
import { reportError, reportException, reportNotConnected } from '../core/error.js';
import { LoadGauge, loadGaugeTemplate } from '../core/loadgauge.js';
import Uploader from './upload.js';

// the Archive's gocryptfs passfile, ram/store/fusearch.txt on the host
const ARCHIVE_PASSWORD_FILE = 'fusearch';
const OPTIONS_WINDOW_CLASS = 'svropt__prompt';
const OPTIONS_PANEL_CONTAINER_ID = 'svropt-panel-container';
// every option panel button's size
const OPTION_BUTTON_CLASS = 'svropt_button';
// a panel without a title (the LAN Scanner, the upload)
const TITLE_HIDDEN_CLASS = 'is-hidden';

// the LAN Scanner (Scanner), the backup wizard (Backup), the VMs window (VMs), the
// Disks window (Disks), the UPS window (UPS) and the Status window (Status), each
// loaded by its first use; main.js preloads them
export const loadLanScanner = onDemandModule(() => import('./lanscan.js'), 'the LAN scanner');
export const loadBackupWizard = onDemandModule(() => import('./backup.js'), 'the backup wizard');
export const loadVmsWindow = onDemandModule(() => import('./vms.js'), 'the VMs window');
export const loadDisksWindow = onDemandModule(() => import('./disks.js'), 'the Disks window');
export const loadUpsWindow = onDemandModule(() => import('./ups.js'), 'the UPS window');
export const loadPveStatusWindow = onDemandModule(() => import('./pvestatus.js'), 'the Status window');

// The options window's title over a panel, per panel template: the icon of the button
// that opens it and its name, shown in capitals; a panel not listed (the LAN Scanner,
// the upload) has none. The functions are hoisted, so they can key the map here.
const OPTIONS_TITLE_ID = 'svropt-title';
const PANEL_TITLES = new Map([
  [svrOptMainTemplate, { icon: 'fad fa-server', text: 'Server Options' }]
]);

//// page templates ////

// one plain button of an option panel
function optionButton(buttonId, icon, label, extraClass = '') {
  return gridButtonTemplate({
    buttonId: buttonId,
    icon: icon,
    label: label,
    buttonClass: `${OPTION_BUTTON_CLASS} ${extraClass}`.trim()
  });
}

// an option panel button with its menu: btn-menu-<name> opening <name>-menu
function optionMenu(name, icon, label, menuContent) {
  return dropdownButtonTemplate({
    buttonId: `btn-menu-${name}`,
    icon: icon,
    label: label,
    buttonClass: OPTION_BUTTON_CLASS,
    menuId: `${name}-menu`,
    menuClass: 'dd-button',
    menuContent: menuContent
  });
}

// handlers that open the menus optionMenu() draws
function menuOpeners(names) {
  const listeners = {};
  names.forEach(name => {
    listeners[`btn-menu-${name}`] = () => openDropdown(`${name}-menu`);
  });
  return listeners;
}

// The options window: the panel's title (drawn by drawPanelTitle()) over the container
// for the panels, and the Archive's password and progress over them.
export function serverOptionsTemplate() {
  return `
<div class="svropt__prompt prompt_win">
  ${windowTitleTemplate({
    titleId: OPTIONS_TITLE_ID,
    titleClass: `svropt__title ${TITLE_HIDDEN_CLASS}`
  })}
  <div id="${OPTIONS_PANEL_CONTAINER_ID}"></div>
  ${archiveOverlayTemplate()}
</div>`;
}

// the server's main panel
function svrOptMainTemplate() {
  return `
<div class="svropt__panel svropt__main">
  ${optionMenu('archive', 'fad fa-th', 'Archive', `
      <a id="btn-archive-attach"><i class="fad fa-link"></i> Attach</a>
      <a id="btn-archive-detach"><i class="fad fa-eject"></i> Detach</a>`)}
  ${optionButton('btn-open-status', 'fad fa-info', 'Status')}
  ${optionButton('btn-open-disks', 'fad fa-hdd', 'Disks')}
  ${optionButton('btn-open-backup', 'fad fa-sync', 'Backup')}
  ${optionButton('btn-svr-netscan', 'fad fa-chart-network', 'Scanner')}
  ${optionButton('btn-open-vms', 'fad fa-cubes', 'VMs')}
  ${closeButtonTemplate({
    buttonId: 'btn-close-svr-opt1',
    onClose: () => closeServerOptions(),
    buttonClass: OPTION_BUTTON_CLASS
  })}
  ${optionButton('btn-upload', 'fad fa-cloud-upload', 'Upload')}
  ${optionButton('btn-open-ups', 'fad fa-car-battery', 'Battery')}
</div>`;
}
registerListeners({
  'btn-upload':           () => showUpload(),
  ...menuOpeners(['archive']),
  'btn-archive-attach':   () => askArchivePassword(),
  'btn-archive-detach':   () => detachArchive(),
  'btn-svr-netscan':      () => openLanScanner(),
  'btn-open-backup':      () => openBackupWizard(),
  'btn-open-vms':         () => openVmsWindow(),
  'btn-open-disks':       () => openDisksWindow(),
  'btn-open-ups':         () => openUpsWindow(),
  'btn-open-status':      () => openPveStatusWindow()
});

//// options window ////

// Server button: the options window on its main panel.
export function openServerOptions() {
  openServerPanel(svrOptMainTemplate);
}

// Puts every Server window away: closes the options window, an Archive attach or detach
// running on (its progress is shown again by Archive's Attach or Detach); apt.js does
// this as it opens the camera.
export function closeServerWindows() {
  closeServerOptions();
}

// Opens the options window on one of its panels. afterDraw(panelContainer) runs once the
// panel is drawn, as the LAN Scanner and upload panels bind themselves.
// openServerPanel(svrOptMainTemplate)
function openServerPanel(panelTemplate, afterDraw = null) {
  closeServerOptions();
  const panelContainer = document.getElementById(OPTIONS_PANEL_CONTAINER_ID);
  panelContainer.innerHTML = panelTemplate();
  drawPanelTitle(panelTemplate);
  // a column (server.css), so a panel that sizes itself by the window (the LAN Scanner)
  // takes the height the title leaves
  classDisplay(OPTIONS_WINDOW_CLASS, "flex");
  if (afterDraw) {
    afterDraw(panelContainer);
  }
}

// Titles the options window for the panel drawn from panelTemplate, or hides the title
// for a panel PANEL_TITLES does not list.
// drawPanelTitle(svrOptMainTemplate) -> the server icon and "SERVER OPTIONS"
function drawPanelTitle(panelTemplate) {
  const titleRow = document.getElementById(OPTIONS_TITLE_ID);
  const panelTitle = PANEL_TITLES.get(panelTemplate);
  if (!panelTitle) {
    titleRow.classList.add(TITLE_HIDDEN_CLASS);
    return;
  }
  setWindowTitle(titleRow, panelTitle.text, panelTitle.icon);
  titleRow.classList.remove(TITLE_HIDDEN_CLASS);
}

// Closes the options window and its menus, and removes the panel, stopping the LAN
// Scanner's scan when it is the one shown; an upload and an Archive attach or detach
// go on.
function closeServerOptions() {
  removeDropdowns();
  closeArchiveOverlay();
  const lanScanModule = loadLanScanner.loaded();
  if (lanScanModule) {
    lanScanModule.closeLanScanner();
  }
  classDisplay(OPTIONS_WINDOW_CLASS, "none");
  const panelContainer = document.getElementById(OPTIONS_PANEL_CONTAINER_ID);
  panelContainer.innerHTML = "";
}

// Main panel, Backup: closes the options window and opens the backup wizard (backup.js),
// whose Back comes back to the main panel.
async function openBackupWizard() {
  closeServerOptions();
  const backupModule = await loadBackupWizard();
  if (backupModule) {
    backupModule.openBackupWizard({ onBack: () => openServerPanel(svrOptMainTemplate) });
  }
}

// Main panel, VMs: closes the options window and opens the VMs window (vms.js), whose
// Back comes back to the main panel.
async function openVmsWindow() {
  closeServerOptions();
  const vmsModule = await loadVmsWindow();
  if (vmsModule) {
    vmsModule.openVmsWindow({ onBack: () => openServerPanel(svrOptMainTemplate) });
  }
}

// Main panel, Disks: closes the options window and opens the Disks window (disks.js),
// whose Back comes back to the main panel.
async function openDisksWindow() {
  closeServerOptions();
  const disksModule = await loadDisksWindow();
  if (disksModule) {
    disksModule.openDisksWindow({ onBack: () => openServerPanel(svrOptMainTemplate) });
  }
}

// Main panel, Battery: closes the options window and opens the UPS window (ups.js), whose
// Back comes back to the main panel.
async function openUpsWindow() {
  closeServerOptions();
  const upsModule = await loadUpsWindow();
  if (upsModule) {
    upsModule.openUpsWindow({ onBack: () => openServerPanel(svrOptMainTemplate) });
  }
}

// Main panel, Status: closes the options window and opens the Status window
// (pvestatus.js), whose Back comes back to the main panel.
async function openPveStatusWindow() {
  closeServerOptions();
  const statusModule = await loadPveStatusWindow();
  if (statusModule) {
    statusModule.openPveStatusWindow({ onBack: () => openServerPanel(svrOptMainTemplate) });
  }
}

// What the LAN Scanner and upload panels' Close and Back do: close the options window, or
// go back to the main panel.
const PANEL_ACTIONS = {
  onClose: () => closeServerOptions(),
  onBack: () => openServerPanel(svrOptMainTemplate)
};

// Network menu, LAN Scanner: the scanner's panel (lanscan.js), which starts a scan.
async function openLanScanner() {
  removeDropdowns();
  const lanScanModule = await loadLanScanner();
  if (lanScanModule) {
    openServerPanel(lanScanModule.lanScannerTemplate,
      () => lanScanModule.openLanScanner(PANEL_ACTIONS));
  }
}

// Upload button: opens the file dialog, whose files' progress shows as a panel (upload.js);
// while an upload runs, its panel instead.
function showUpload() {
  removeDropdowns();
  if (!App.uploader) {
    App.uploader = new Uploader({
      showPanel: (panelTemplate, afterDraw) => openServerPanel(panelTemplate, afterDraw),
      ...PANEL_ACTIONS
    });
  }
  App.uploader.pick();
}

/////// Archive ///////

// The Archive's attach and detach, drawn over the options window with the lists
// window's dialog rules (lists.css): Attach first asks for the password, and once it is
// sent the server windows' loading gauge (loadgauge.js) takes the password's place; Detach
// shows the gauge at once. The host's command (apicmds.sh) streams through /api/svrcmd and
// prints its steps as event lines, which the gauge draws, each field split by |:
//   @STEP|<state>|<n>|<count>|<detail>    @STEP|unlocking|3|5|Unlocking the Archive with gocryptfs
//   @RESULT|<state>|<detail>              @RESULT|attached|2481 items in /mnt/fusemnts/Archive
// One runs at a time from this page: Attach or Detach pressed while one runs shows it
// again. Closing the dialog or the options window leaves it running on the host.
const ARCHIVE_OVERLAY_ID = 'svropt__arch';
const PASSWORD_DIALOG_ID = 'svropt__pwd';
const PASSWORD_BOX_ID = 'svropt__pwd-box';
const PASSWORD_ERROR_ID = 'svropt__pwd-err';
const PASSWORD_CANCEL_BUTTON_ID = 'svropt__btn-pwd-cancel';
const PASSWORD_UNLOCK_BUTTON_ID = 'svropt__btn-pwd-unlock';
const PROGRESS_DIALOG_ID = 'svropt__arch-progress';
const PROGRESS_GAUGE_ID = 'svropt__arch-gauge';
const PROGRESS_CLOSE_BUTTON_ID = 'svropt__btn-arch-close';

// the commands and the file their output shares on the host (file-monitor.sh
// outputRoutes: ram/store/regions.txt), so one waits for the other
const SVRCMD_ROUTE = 'api/svrcmd';
const ARCHIVE_OUTPUT_FILE = 'regions';
const ATTACH_COMMAND = 'mnt_arch_region';
const DETACH_COMMAND = 'unmnt_arch_region';
const ARCHIVE_TITLES = {
  [ATTACH_COMMAND]: 'Archive Attach',
  [DETACH_COMMAND]: 'Archive Detach'
};
const STREAM_CUT_SHORT = 'The connection closed before the server finished.';

// The gauge: its waiting bar creeps, filling two thirds only by GAUGE_EXPECTED_MS, so
// the host's first step (usually within a second) seldom draws it back; one still waiting after GAUGE_SLOW_MS says the server is slow. Each state's
// icon, word, line and tone: the host's step and result states (apicmds.sh), their line
// its detail (but for wrongpass), and the page's own (asking, slow, sending, waiting, offline).
const GAUGE_EXPECTED_MS = 6000;
const GAUGE_SLOW_MS = 8000;
const ARCHIVE_STATES = {
  sending:     { icon: 'fad fa-paper-plane', word: 'Sending', line: 'Sending the password to the server' },
  asking:      { icon: 'fad fa-server', word: 'Starting', line: 'Waiting for the server to begin' },
  slow:        { icon: 'fad fa-hourglass-half', word: 'Starting', line: 'The server is slow to begin' },
  waiting:     { icon: 'fad fa-hourglass-half', word: 'Waiting', line: '<command> is still running' },
  checking:    { icon: 'fad fa-search', word: 'Checking', line: '<detail>' },
  detaching:   { icon: 'fad fa-eject', word: 'Detaching', line: '<detail>' },
  unlocking:   { icon: 'fad fa-key', word: 'Unlocking', line: '<detail>' },
  shredding:   { icon: 'fad fa-eraser', word: 'Securing', line: '<detail>' },
  verifying:   { icon: 'fad fa-clipboard-check', word: 'Verifying', line: '<detail>' },
  attached:    { icon: 'fad fa-link', word: 'Attached', line: '<detail>' },
  detached:    { icon: 'fad fa-unlink', word: 'Detached', line: '<detail>' },
  notattached: { icon: 'fad fa-unlink', word: 'Not Attached', line: '<detail>', tone: 'warn' },
  busy:        { icon: 'fad fa-lock', word: 'In Use', line: '<detail>', tone: 'warn' },
  // the word says it all, so the host's detail is left out
  wrongpass:   { icon: 'fad fa-lock', word: 'Unlock Failed', line: '', tone: 'failed' },
  failed:      { icon: 'fad fa-exclamation-triangle', word: 'Failed', line: '<detail>', tone: 'failed' },
  offline:     { icon: 'fad fa-wifi-slash', word: 'No Answer', line: '<detail>', tone: 'failed' }
};
// the host's step states and result states (apicmds.sh)
const STEP_STATES = ['checking', 'detaching', 'unlocking', 'shredding', 'verifying'];
const RESULT_STATES = ['attached', 'detached', 'notattached', 'busy', 'wrongpass', 'failed'];

// The run shown or last shown, or null: { command, what, gauge, abortController,
// finished }; finished once its result is drawn.
let archiveRun = null;

// The overlay's markup, in the options window from the start and hidden: the password
// dialog (the Archive title, one password box, a line for a missing password, then Cancel and
// Unlock) and the progress dialog (the gauge, its title hidden by it, then Close).
function archiveOverlayTemplate() {
  return `
  <div class="list__overlay" id="${ARCHIVE_OVERLAY_ID}">
    <div class="list__dialog" id="${PASSWORD_DIALOG_ID}">
      ${windowTitleTemplate({ icon: 'fad fa-lock', text: 'Unlock Archive' })}
      ${textBoxTemplate({ boxId: PASSWORD_BOX_ID, type: 'password', placeholder: 'Enter password' })}
      <div class="list__pwerr" id="${PASSWORD_ERROR_ID}"></div>
      <div class="list__dialog-btns">
        ${closeButtonTemplate({
          buttonId: PASSWORD_CANCEL_BUTTON_ID,
          onClose: () => closeArchiveOverlay(),
          buttonClass: 'list__dlg-btn'
        })}
        ${gridButtonTemplate({
          buttonId: PASSWORD_UNLOCK_BUTTON_ID,
          icon: 'fad fa-lock-open',
          label: 'Submit',
          buttonClass: 'list__dlg-btn'
        })}
      </div>
    </div>
    <div class="svropt__arch-progress" id="${PROGRESS_DIALOG_ID}">
      ${windowTitleTemplate({ icon: 'fad fa-th', text: 'Archive' })}
      ${loadGaugeTemplate(PROGRESS_GAUGE_ID)}
      <div class="list__dialog-btns">
        ${closeButtonTemplate({
          buttonId: PROGRESS_CLOSE_BUTTON_ID,
          onClose: () => closeArchiveOverlay(),
          buttonClass: 'list__dlg-btn'
        })}
      </div>
    </div>
  </div>`;
}
registerListeners({
  'svropt__btn-pwd-unlock': () => submitPassword()
});

// True while an attach or detach has not finished.
function archiveRunning() {
  return archiveRun !== null && !archiveRun.finished;
}

// Shows one of the overlay's dialogs: showArchiveDialog(PASSWORD_DIALOG_ID)
function showArchiveDialog(dialogId) {
  [PASSWORD_DIALOG_ID, PROGRESS_DIALOG_ID].forEach(eachId => {
    let display = 'none';
    if (eachId === dialogId) {
      display = 'block';
    }
    setDisplayById(eachId, display);
  });
  setDisplayById(ARCHIVE_OVERLAY_ID, 'flex');
}

// Archive > Attach: asks for the password over the options window, or, while an attach
// or detach runs, shows its progress.
function askArchivePassword() {
  removeDropdowns();
  if (archiveRunning()) {
    showArchiveDialog(PROGRESS_DIALOG_ID);
    return;
  }
  const passwordBox = document.getElementById(PASSWORD_BOX_ID);
  passwordBox.value = '';
  // set, not added, so showing the dialog again leaves one handler
  passwordBox.onkeyup = (keyEvent) => {
    if (keyEvent.key === 'Enter') {
      submitPassword();
    } else if (keyEvent.key === 'Escape') {
      closeArchiveOverlay();
    }
  };
  showPasswordError('');
  showArchiveDialog(PASSWORD_DIALOG_ID);
  passwordBox.focus();
}

// Unlock: the password dialog gives way to the gauge, which shows the password being
// saved to the file the host reads, then follows the attach; an empty box says so instead.
async function submitPassword() {
  const passwordBox = document.getElementById(PASSWORD_BOX_ID);
  const password = passwordBox.value;
  if (archiveRunning()) {
    return;
  }
  if (password === '') {
    showPasswordError('password cannot be empty');
    passwordBox.focus();
    return;
  }
  passwordBox.value = '';
  const run = beginArchiveRun(ATTACH_COMMAND);
  run.gauge.step('sending', 0);
  const sent = await writeFile(ARCHIVE_PASSWORD_FILE, password);
  if (run !== archiveRun) {
    return;
  }
  if (sent !== true) {
    reportFileFailure('saving the Archive password');
    endArchiveRun(run, 'offline', { detail: 'The password did not reach the server' });
    return;
  }
  followArchiveCommand(run);
}

// Archive > Detach: the gauge follows the detach at once, or, while an attach or detach
// runs, shows its progress.
function detachArchive() {
  removeDropdowns();
  if (archiveRunning()) {
    showArchiveDialog(PROGRESS_DIALOG_ID);
    return;
  }
  const run = beginArchiveRun(DETACH_COMMAND);
  followArchiveCommand(run);
}

// A new run in the progress dialog, a finished one's gauge replaced:
// beginArchiveRun(DETACH_COMMAND) -> { command, what, gauge, ... }
function beginArchiveRun(command) {
  dropArchiveRun();
  const title = ARCHIVE_TITLES[command];
  const run = {
    command: command,
    what: `running ${title}`,
    gauge: null,
    abortController: new AbortController(),
    finished: false
  };
  archiveRun = run;
  showArchiveDialog(PROGRESS_DIALOG_ID);
  const progressDialog = document.getElementById(PROGRESS_DIALOG_ID);
  setWindowTitle(progressDialog.querySelector(':scope > .win-title'), title);
  run.gauge = new LoadGauge({
    win: progressDialog,
    gaugeId: PROGRESS_GAUGE_ID,
    parts: [],
    states: ARCHIVE_STATES,
    expectedMs: GAUGE_EXPECTED_MS,
    slowMs: GAUGE_SLOW_MS
  });
  return run;
}

// Starts the command on the host and draws each step as its event arrives (one JSON
// event per line, see www/nodeapi/svrcmd.js), shown or hidden, until it ends or fails.
async function followArchiveCommand(run) {
  run.gauge.start();
  const streamURL = apiURL(SVRCMD_ROUTE, { cmd: run.command, out: ARCHIVE_OUTPUT_FILE });
  try {
    const ended = await readEventStream(streamURL, run.abortController.signal,
      (outputEvent) => readArchiveEvent(run, outputEvent));
    if (!ended) {
      reportNotConnected(run.what, STREAM_CUT_SHORT);
      endArchiveRun(run, 'offline', { detail: STREAM_CUT_SHORT });
    }
  } catch (error) {
    if (error.name === 'AbortError') {
      return;
    }
    reportError(run.what, error);
    endArchiveRun(run, 'failed', { detail: error.message });
  }
}

// A command's title: 'unmnt_arch_region' -> 'Archive Detach'; one not listed goes by
// its name.
function archiveTitle(command) {
  const title = ARCHIVE_TITLES[command];
  if (title) {
    return title;
  }
  return command;
}

// Acts on one event of the stream; true once it is the last ('done' or 'error').
function readArchiveEvent(run, outputEvent) {
  switch (outputEvent.type) {
    case 'waiting':
      // the other Archive command holds the output file, on this page or another's
      run.gauge.step('waiting', 0, { command: archiveTitle(outputEvent.command) });
      return false;
    case 'text':
      outputEvent.text.split('\n').forEach(line => readArchiveLine(run, line));
      return false;
    case 'done':
      if (!run.finished) {
        endArchiveRun(run, 'failed', { detail: `Ended with no result (exit code ${outputEvent.code})` });
      }
      return true;
    case 'error':
      // "unmnt_arch_region did not start"
      reportException(run.what, outputEvent.message);
      endArchiveRun(run, 'failed', { detail: outputEvent.message });
      return true;
    default:
      return false;
  }
}

// Draws one line of the host's output when it is a step or the result; the rest (the
// trailer) is left out. readArchiveLine(run, '@STEP|checking|1|3|Checking whether ...')
function readArchiveLine(run, line) {
  const fields = line.split('|');
  const eventName = fields[0];
  const state = fields[1];
  if (eventName === '@STEP' && STEP_STATES.includes(state)) {
    const stepNumber = Number(fields[2]);
    const stepCount = Number(fields[3]);
    // a step is drawn begun, the bar full only once the result lands
    const stepShare = stepNumber / (stepCount + 1);
    const percent = Math.round(100 * stepShare);
    run.gauge.step(state, percent, { detail: fields.slice(4).join('|') });
    return;
  }
  if (eventName === '@RESULT') {
    let resultState = state;
    if (!RESULT_STATES.includes(resultState)) {
      resultState = 'failed';
    }
    endArchiveRun(run, resultState, { detail: fields.slice(2).join('|') });
  }
}

// The run has ended: its result stays on the gauge at a full bar.
function endArchiveRun(run, state, fill) {
  if (run !== archiveRun || run.finished) {
    return;
  }
  run.finished = true;
  run.gauge.show(state, fill);
}

// Forgets a finished run, its gauge stopped; one still running is kept.
function dropArchiveRun() {
  if (archiveRun === null || !archiveRun.finished) {
    return;
  }
  archiveRun.abortController.abort();
  archiveRun.gauge.destroy();
  archiveRun = null;
}

// writes the password dialog's error line, or clears it with ''
function showPasswordError(text) {
  const errorLine = document.getElementById(PASSWORD_ERROR_ID);
  if (errorLine) {
    errorLine.innerText = text;
  }
}

// Hides the overlay, leaving no password in its box; a finished run is forgotten, one
// still running is followed on and shown again by Attach or Detach.
function closeArchiveOverlay() {
  const passwordBox = document.getElementById(PASSWORD_BOX_ID);
  if (passwordBox) {
    passwordBox.value = '';
  }
  showPasswordError('');
  setDisplayById(ARCHIVE_OVERLAY_ID, 'none');
  dropArchiveRun();
}
