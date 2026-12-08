# Automate Home Automation Website

Project reference imported from the Claude chat "Automate" project doc (Oct 11, 2026) and checked against the code.

## Where things are

| Path (this repo) | What | Deployed to |
| --- | --- | --- |
| `html/` | The UI: `index.html`, one ES module per feature, `styles/`, `img/`, `fonts/` | `/var/www/html` (staged via `/opt/rpi/config/html/`) |
| `nodeapi/` | The node API (Express 5, CommonJS): `server.js` entry, `controller.js` dispatch, one module per service, and `opts.json`, its lists (see *Node API*) | `/opt/nodeapi`, run by `nodeapi.service` |
| `docs/guest-controls-reference.html` | How the Server window's AFP, CIFS, Xana, Router and UniFi controls worked (UI, API and host code, with findings), kept for their re-implementation as a common guest UI after they were removed | Not deployed |
| `nodeapi/api-install.sh` | Installs the staged API into `/opt/nodeapi`, run by the automate and Pi installers: copies new and changed files, deletes files no longer deployed (keeping `node_modules`, dotfiles and `package-lock.json`), and prints a table of each, as the minifier does. A staged folder without `server.js` is refused | `/opt/nodeapi/api-install.sh` |
| `nodeapi/www-minify.sh` | Minifies the deployed site in place and combines its stylesheets, run by the installer | `/opt/nodeapi/www-minify.sh` |
| `fontawesome/` | The Font Awesome Pro 5.15 kit (its `.woff2` fonts only) and `build-icons.py`, which builds the icons the site uses into the folder given with `--out` (never inside `html/`): `styles/icons.min.css`, and one font per style a page uses, `fonts/fa-solid`, `fa-regular`, `fa-light`, `fa-duotone` or `fa-brands.woff2` (`fas`, `far`, `fal`, `fad`, `fab`). The built files are not in the repo (git-ignored): `../login.sh` builds them on `mgmt` and adds them to every deploy | Not deployed |
| `../automate/config/` | Host config: `installer.sh`, `lighttpd.conf`, `lighttpd.service`, `nodeapi.service` | the Automate server |
| `../login.sh` | Deploys from the repo root: rsyncs `shared/html/` and `shared/nodeapi/` to a host | |

There is no build step, test suite or linter in the repo; `html/` is served as written and minified only on the host, apart from its icons, which are built at deploy (see *Testing the site* for a local copy). On the host, saved state and each server command's output (any `*.save` file) is read and written under `/var/www/html/ram/`, apart from the passfiles `bkppwd.save` and `fusearch.save`, which are only written; the API's own lists are in `/opt/nodeapi/opts.json` (see *API lists*).

## Overview

Automate is a one-page home automation site that runs the apartment's lights, audio, PCs, LEDs and doorway camera from a phone or browser. It is plain JavaScript ES modules with no framework: `index.html` loads `main.js`, which draws the whole page from template literals and imports one module per feature and one per room.

The modules import in one direction only, so none of them can call back up: `opts.js` (the site's options) at the bottom, `error.js` (the message popup and error reports) above it, `utils.js` above that, `volctrl.js` (the amp rooms' volume controls) and `dropdowns.js` above it, the room modules (`livingrm.js`, `bedrm.js`, `bathrm.js`), the Server window (`server.js`) and the temperature window (`thermo.js`) above that, and `main.js` on top. What `dropdowns.js` needs from the page (the rooms, the LED text scroller, the browser settings, the bookmarks and weather menus) is handed to it once by `configureMenus()` in `main.js`.

One codebase serves three device models. `main.js` reads the model at load from `PAGE_NAME` and `LED_PI` in `opts.js`, names the page (its title and the About window) `PAGE_NAME`, and draws only that model's markup; markup for the other models never reaches the page.

| Model | Detected by | What it draws |
| --- | --- | --- |
| Server | `PAGE_NAME` is `SITE_NAME` (`Automate`), as `opts.js` is served on the automate host | Full page: top nav (main menu, bookmarks, room selector, room status, weather), APT, Pixels and room groups, server options |
| LED Pi | any other `PAGE_NAME`, with `LED_PI` set to true in `opts.js` by the module's installer (`ledwall`, `ledgrid`, `ktchpi`) | Pixels group, LED text scroller, Pi main menu, network icon |
| Pi | any other `PAGE_NAME`, with `LED_PI` left false (a Pi's installer sets its `brand.txt` name there: "Bedroom", "AudioCPU", "Doorway") | Pi main menu, network icon |

`opts.js` holds the site's options, imports nothing and is never minified (`www-minify.sh` skips it), so an installer can rewrite one of its lines with `sed`: `LED_PI` (false as deployed), `SITE_NAME` (`Automate`: the server's page name, the console log prefix and error text), `PAGE_NAME` (`SITE_NAME` as deployed; the Pi installer, `rpi/config/installer.sh` under `## Set module name in website`, rewrites the line to the module's `brand.txt` name, or `RaspberryPi` without one, escaped for a JS string), `HOME_PAGE_URL` (a Pi menu's Home row) and `EXT_PAGES` (the hosts the YouTube and Media buttons open). It also holds the page's fixed lists, one `[value, name]` pair per row, laid out in two columns: `LED_EFFECTS` (the Animated menu's `[command, name]`, also the Pixels window's effect names), `THEME_COLORS` (the theme colour picker's swatches) and `DEVICE_COLORS` (the colour picker's swatches for the pixels and the bed lights, its default palette). `index.html` has no `<title>`: `main.js` sets it, so the tab shows the address until the page loads, and a bookmark of the site gets no title from the lookup. Every deploy brings `opts.js` back as written, then a LED module's installer sets `LED_PI` to true under `## Enable Pixel Menu in Website`, after its `## Set LED Type` step. The model does not depend on the Pi's name: the kitchen Pi (brand "KitchenPi") is a LED Pi.

lighttpd serves the static files and reverse-proxies `/api` to the node API on 127.0.0.1:3000. Every button press becomes a `GET /api?action=…&arg=…&var=…`, saved files are read and written through `/api/read` and `/api/write`, uploads go to `/api/upload`, the doorway camera streams from `/api/camera/doorway`, the LAN Scanner's scan streams from `/api/netscan`, a Server window command's output streams from `/api/svrcmd` and the backup wizard runs through `/api/backup/…`.

## Architecture

The browser never talks to a device: every press is a request to the node API, and `executeMain()` in `controller.js` dispatches it to the room or device it names.

`browser → lighttpd → /api → node API (127.0.0.1:3000) → executeMain() → room transmitter / Pico / Pi`

Room transmitters answer the Automate API on port 80 (`callApi`), Pico controllers answer `?<cmd>,,<value>~` on port 4000 (`callPico`), and every call gives up after 3 s. A room status (`lrstatus`, `brstatus`, `bthrstatus`) reads all of a room's devices and the thermostat at once and answers `{ roomState, devices, HVAC }`. The routes, the command table and the API's modules are under *Node API*.

## How the page is built

The page is drawn once from template functions in `main.js`, and every button reaches its handler through one click listener on `document`.

1. **Load.** On `DOMContentLoaded`, `holdTransitions()` puts `page-loading` on `<html>`, which turns every transition off (`main.css`) until the first frame is on screen, so the page shows at once rather than fading in. `installViewportScale()` (`viewport.js`) sets the page's scale for a phone or tablet (see *Page scale*), then `loadPage()` reads the model and injects the markup from `buildPageHTML()`, `loadMainMenu()` paints the kept theme colour, and `installWindowStack()` (`winstack.js`) starts layering the windows (see *Window stack*). The theme comes before the window stack, the first thing to read the page's styles: styles read without it would fade to it, the buttons and outlines coming in from no colour.
2. **Features.** `loadFeatures()` starts the server-only parts (the last room from `localStorage` key `ctls-mode`, the room selector's swipe (`RoomSwipe`), `RoomStateManager`, `WeatherWidget`, and once the page is idle the preload of the feature windows, which `main.js` otherwise loads on their first press: thermostat, Pixels, colour picker, lists, bookmarks, camera, LAN Scanner, backup wizard), then the stars background and the activity timer.
3. **Buttons.** Each template is followed by `registerListeners({ id: handler })`, in `main.js`, in each room module and in `server.js` alike. The map and `dispatchRegisteredListener()` live in `utils.js`; one delegated listener walks up from the clicked element to the first id in that map, so markup drawn later (room grids, server panels) needs no binding.
4. **Every click.** `handleClicks()` restarts the 50 s activity timer (on expiry the stars and the room status refresh pause) and closes open menus unless the click was on a `.button`, a bookmark or a `.nohide` element.
5. **Teardown.** `removeDropdowns()` closes menus and destroys their toggle switches; `App.destroyAll()` on `pagehide` ends every running service (not `beforeunload`, which iOS Safari never fires), and a page the browser brings back from its back / forward cache reloads.

Shared state lives on `window.App`: the service instances (room status, stars, lists, bookmarks, camera, colour prompt, bathroom settings), the drawn menu rows, the open toggle switches and the current room.

### Dynamic menus

All of the menu code is in `dropdowns.js` (styles in `styles/dropdowns.css`). Most dropdowns are filled from text rows, one per line, as `HOST|TYPE|NAME`; a row that sends a command carries `cmd~<host>~<command>` in its first field. `drawMenu(data, menuId, { MenuScroll })` turns the rows into links, and `createListItem()` builds each one through the `ROW_BUILDERS` table, one function per row type. Each request stamps a token (`beginMenuRequest()`), and a reply that lands after another menu was opened is dropped.

`openDeviceMenu(config)` is the common path for a device button: open the dropdown, show the button spinner, send one command, build rows from the reply, draw. `showPowerMenu(target, menu)` is the on / off and slider menu, and `showInputMenu(config)` an amp's input list.

| Row type | Draws | Sends |
| --- | --- | --- |
| `grnind` · `ylwind` · `blkind` · `redind` · `noind` | Label with a green, yellow, black or red dot, or none | The row's command on click, for `cmd~` rows |
| `toggle` | `ToggleSwitch` from the device's 1 / 0 | `<command>on` / `<command>off` |
| `slider` | 0–255 slider | `<command>_set_<n>` while sliding, 120 ms throttle (`SLIDER_MS`); the release value always sent last |
| `slidercust` | 1–255 slider | As `slider` |
| `on` · `off` · `pause` | Label with an icon | The row's command |
| `chk` | Switch for a browser-side setting (stars animation) | Nothing; saved in `localStorage` |
| `room` | A room name | Switches room and restarts the room status |
| `subs` | Subwoofer mode, red when on | Turns the volume buttons into subwoofer controls |
| `link` | A URL | Opens it |
| `ledeffectmenu` · `relaxmenu` · `relaxactive` · `relaxstop` | LED effects, relax sounds | The effect or sound named |
| `pixelsmore` | More... with a gear, under the Pixels Control slider (server only) | Nothing; opens the Pixels window through the `openPixels` hook |

## The page

The server page is a top bar over three outlined button groups: APT over Pixels in the left column, the current room on the right. In portrait the room group sits under the others; under 700 px of height it stands beside them, both columns ending level.

### Page scale

On a phone or tablet the page's scale is the width its viewport tag names, which the browser fits to the screen; a desktop browser ignores the tag and shows the page at its own size. `index.html` names 490 px (`width=490`), the width of a button group and its margin, so on a phone held upright the groups fill the screen from edge to edge. `viewport.js` (`MOBILE_PAGE_WIDTH`) then rewrites the tag for the screen, before the page is drawn and again when the device is turned:

| Screen | Viewport tag | Scale |
| --- | --- | --- |
| Short side under 490 points (a phone), upright | `width=490` | Short side / 490 (0.8 on a 390-point phone) |
| The same phone held sideways | `width=<long side / scale>` (1060 on a 390 × 844 phone) | The same as upright |
| Short side of 490 points or more (a tablet) | `width=device-width, initial-scale=1` | 1: one CSS px per point |

The width comes from `screen.width` and `screen.height` alone (and `screen.orientation`, since iOS reports both as they are upright), never from the page's own size, so the resize a new width causes changes nothing. While the browser reports no screen size (0 × 0), the tag is left as it is. Pinch zoom is left on.

### Top bar

Every icon in the bar is the size of the status light's dot: `--nav-status-size` on `.topnav` (`styles/main.css`) sets the light, and `--nav-icon-size` is worked out from it, so the bar's sizes are changed there alone and do not follow the site's font size. Each icon's anchor (main menu, bookmarks and the add button drawn beside it while its menu is open, status light, weather, and a Pi's network icon) takes the `.nav-icon` class, one slot one icon wide with the icon centred in it and half of `--nav-icon-gap` (on `.topnav`, 20 px) each side, so the icons are always that gap apart and the end ones half a gap from the bar's ends; a glyph wider than the slot (the star, the wider weather icons) overhangs it evenly, and the bar never moves as the weather icon changes. A new bar icon takes the class and nothing else for its size or spacing.

| Item | What it does |
| --- | --- |
| Main menu (list icon) | About window, Colors (theme colour picker, its swatches `THEME_COLORS` in `opts.js`), stars animation switch. The Pi models get About, Colors, stars and Home. |
| Bookmarks (star) | Bookmarks menu with search, add, edit and drag re-order, kept in a file under its own edit lock |
| Room selector (centre) | The current room's name, as text only, on the face of a cube (`roomswipe.js`, `styles/roomswipe.css`). A tap opens a menu of the other rooms; a swipe turns the cube with the finger, left to the next room and right to the previous one in `ROOM_CONFIGS` order, wrapping round. A release past 30% of the face's width, or a flick, turns it a quarter, and the room is drawn as the turn lands; a shorter swipe springs back, and a swipe never opens the menu. The room status is read only once the cube has rested on a room for 0.6 s, so a run of swipes reads the last room alone (a room picked from the menu meanwhile is read at once, and the rest does not read it again). The faces share one grid cell with an invisible copy of every room's name, so the cube is the widest name wide whichever room it shows, and a name too long for the bar ends in an ellipsis |
| Room status light (right) | Polls `<room>status` every 10 s with a countdown ring; hatched once the readings go stale after 50 s idle, red on an error. Tapped, it lists each device with a green, black or red dot, in a menu ending level with the bar's right edge. |
| Weather (right end) | The weather widget, its temperature badge over the icon's top left corner (on the right the bar's end cut it off), and its menu, which also ends level with the bar's right edge; reads the `weather` command every 5 minutes, as long as the API keeps a reading |

### Pixels

- **Colors**: colour prompt for the LED pixels (`leds hex …`).
- **Control**: Off and Pause, a brightness slider for the Fadecandy LEDs, and (server only) **More...**, which opens the Pixels window: one box per LED host the API lists (`fc_host_list`, from `ledHosts` in `opts.json`) with its name, a status line under it, a link to its page and its own brightness slider. Every host is asked for its status at once (`fc_host_status`), so a host that is down shows "Not available" in red without holding up the rest. The status line reads "Maze is active" or "Maze is paused" (the effect's name from `LED_EFFECTS` in `opts.js`), a dot in the colour then "is set" for a solid colour, or "Not active" when stopped or black; a slider sends `fc_host_set_<n>` to its host only, throttled while dragged and once more on release. Close and Refresh span the boxes' width. Refresh reads the host list and every status again, a spinner in its icon's place until all have answered; while the list is unchanged the boxes stay, each slider gliding to its new level (one being held stays put) and a state line that changed switching to its new text at once (`pixels.js`, `styles/pixels.css`).
- **Animated**: two-column menu of the LED effects in `LED_EFFECTS` (`opts.js`, drawn by `showLedEffectMenu()`); its TextScroll entry opens the LED text scroller (colour, font, speed). Shuffle is picked on the server from `ledShuffle` in the API's `opts.json`, so every host plays the same effect; a Pi asked to shuffle on its own (the LED Pi page, the LEDwall's front button) picks from its own copy of the same list.

Effects, Off, Pause and the text scroller send through `sendLeds()` in `dropdowns.js`, which shows a popup naming any LED host that did not answer.

### APT

| Row | Buttons |
| --- | --- |
| 1 | **All Lights** on / off (`lightson`, `lightsoff`) · **Room** on / off (`<room>on`, `<room>off` for the room on screen, whose icon the button shows) · **All Rooms** all on / off (`allon`, `alloff`) |
| 2 | **YouTube** (link) · **HVAC** (the temperature and thermostat window, below) · **Media** (link) |
| 3 | **Doorway** (live camera window, full screen) · **Server** (server options, each command's output in its own window) · **Lists** (lists window) |

The Server button opens the options window on its main panel, over nothing else, and closes the camera window, as the camera puts the Server windows away (`closePopup()` in `main.js`). Over the panel, with a window title (see *Window titles*), the window is titled for the panel shown (`PANEL_TITLES` in `server.js`, drawn by `drawPanelTitle()`): SERVER OPTIONS with the Server button's icon on the main panel, and no title on the LAN Scanner and upload panels. A panel's command runs at once. Archive > Attach first asks for the Archive's password over the options window, drawn as the lists window asks for its own with the lists window's dialog rules (`list__overlay`, `list__dialog` in `lists.css`): the window dimmed, an ARCHIVE PASSWORD title with a lock, one password box, a red line for an empty one ("enter the password"), Cancel (✕) and Unlock, Enter sending and Escape cancelling, with half the dialog's padding above and below; Unlock saves it to `ram/fusearch.save.txt` and runs the attach, and closing the options window clears the box. Then the options window closes and the command output window (`svrout__prompt`) opens in its place at the main options window's size (458 × 482 px, worked out in `server.css` from the options window's measures and its title's band, which the two share), titled with the command's name (`SERVER_COMMANDS` in `server.js`) over a Pico read-out's box (`.pico-logbox`, as the thermostat's status), and fills with the command's output as it runs, read from `GET /api/svrcmd` (see *Node API*). Under the box are Close (✕) and Back (←), icon only, as in the bathroom settings' log view, centred and as far from the box as from the window's edge, faces and walls together; a failure or lost connection writes its reason into the box and reports it through `error.js`, and a non-zero exit code is noted. While the box waits for another command holding the same output file (another user's, or the Archive's other command), it reads "Waiting for Archive Attach to finish...". A command always runs to its end: while it runs, Close and Back put the window away, still following the command, Back then showing the last panel shown and Close nothing; over the panel a bar across its width (`drawRunningBar()`) shows the command's name and state (Running, Finished with a green check, Failed with a red alert) and opens the window again when pressed. The camera puts the window away the same way. Once the command has finished, Close and Back close the window and clear the bar, and a finished command's window is also replaced by the next command. A hidden command that finishes shows it only on the bar, with no notice. Until the command has finished, no other runs from that page: a panel's command and the Archive password are refused with a notice ("[server] System Status is still running."). Each command's output stays in its own file, `ram/<command>.out.save.txt` (the Archive's attach and detach both in `ram/regions.out.save.txt`; see `../README.md`, *Website → host commands*). The main panel covers the LAN Scanner, the guest Wi-Fi, the Archive (Archive: Attach and Detach, under the grid icon the Regions button had), the system's Status and Snapshots (the datastore's ZFS snapshots), each a button of its own, and uploads. Its AFP, CIFS, Xana, Router and UniFi controls were removed pending a common guest UI; how they worked is in `docs/guest-controls-reference.html`. The main panel's Backup button closes the options window and opens the backup wizard (below), which runs through `/api/backup/…` (see *Node API*). All of it lives in `server.js` and `styles/server.css`: the panel templates, the command output window, the Archive password, the guest Wi-Fi window and the upload button. The Server windows are the server page's alone: a Pi's page has no options window, and its Wi-Fi is its top bar icon's (below). Scanner shows the LAN Scanner panel (below), and Upload opens the file dialog, the chosen files' progress then shown as a panel the size of the main panel (`upload.js`, `styles/upload.css`): the file rows, bar and percentage in a box, over a centred row of icon-only buttons the LAN Scanner's size (120 × 70 px), the box as far from their faces as their walls are from the panel's edge: Close (✕), Back (←) and, while the upload runs, Cancel (the box's height and the panel's fixed columns keep the main panel's size whichever buttons show). A run that went well says so only in the panel's heading, with no popup; a failure is still reported. Close and Back leave an upload running, and Upload shows its panel again while it runs; Cancel stops it and is gone once it has ended. Both panels bind themselves once drawn (`openServerPanel(template, afterDraw)`). `main.js` draws the options window's template and opens and puts away the Server windows through `openServerOptions()` and `closeServerWindows()`.

### LAN Scanner

Server > Options > Scanner opens the scanner as a panel of the options window (`lanscan__prompt`, drawn by `lanScannerTemplate()` and bound by `openLanScanner()` in `lanscan.js`, `styles/lanscan.css`; loaded on demand through `loadLanScanner` in `server.js` and preloaded by `main.js`), the window the size the scanner's own window was (492 px wide, 79% of the screen's height, in `dvh`), its list shrinking to the height the options window has under the top bar and the running bar, so Close, Back and Refresh always show whole (the options window is a flex column, shown as `flex` by `openServerPanel()`), which lists every host on the LAN as it is found. Over the list, a flat group titled with the range scanned holds four boxes drawn as the thermostat window's mode and blower boxes: All, Online (its count green), Offline and Tracked, each a count over its icon and name; the picked one takes the theme's button face, and the list shows only its rows. The list, on a Pico log box's black with a grey edge, has one row per host in address order (those without an address last): a 26 px indicator, the address over the MAC in monospace, a 26 px device icon, then the name over the maker. The indicator is blue with SSH in white for a host that answered SSH, green for one that is up without it, and an empty grey ring for a tracked host that is down, whose row turns grey with OFFLINE in the maker's place. A tracked host's name has a pin before it. The device icon is picked from the maker's name (`LANSCAN_VENDOR_ICONS`: Raspberry Pi, Proxmox, Apple and so on), a network icon for any other. A maker in `LANSCAN_VENDOR_LOGOS` (ASUS, Giga-byte, matched in any case) shows its own wordmark instead, from `img/logos/<logo>.svg` (cut down from the Wikimedia Commons logos to their letters, filled black, used as a CSS mask so it takes the icon's colour and greys out with the row), 12 px tall and as wide as its shape, so on that row the name starts after it. A field the scan lacks shows `---`. Close (✕), Back (←) and Refresh, icon only, are under the list: Close shuts the options window and Back goes back to the main panel, both stopping the reading.

The window reads the scan as it streams (`GET /api/netscan`, see *Node API*): it opens with an empty list and "Scanning...", and draws each host the moment its line arrives, redrawing it in place when it is sent again, with the counts following. The tracked hosts (`trackedHosts` in the API's `opts.json`, `ledwall.home`) come first, within about 2 s, and the rest when nmap is done, the tracked ones then gaining their MAC and maker. Refresh clears the list and reads a new scan (one already running on the server is joined), a spinner in its place until the scan ends; leaving the panel stops reading (`closeServerOptions()` calls `closeLanScanner()`). A failure is reported through `error.js` and leaves the rows already drawn: an `error` line as an exception, a stream that ends early as Not connected, with "Scan failed" in the list when it has no rows.

### Backup wizard

Server > Options > Backup opens `bkp__prompt` (`backup.js`, `styles/backup.css`; loaded on demand through `loadBackupWizard` in `server.js` and preloaded by `main.js`), which runs every backup as a job on the host (`tank-backup.sh`, see `../README.md`, *Backup jobs*), apart from the command output window. Under the title, a gauge shows where things stand: a word the title's size (with an icon, apart from a running job's phase) over the site's progress bar (see *Progress bar*), across the window, and a line under the bar. It shows the running job's phase ("Backing up", "Ejecting", "Cancelling...") with its percent on the bar and under it, the last job's result (Done, Problems, Cancelled, the bar full in green, red or yellow) with "started <time>" under it, or the drives' state (Reading, Locked, Ready, No drives, No answer) over an empty bar with the newest last backup under it. The result stays on the gauge when the wizard is opened after the job ended, until a job starts or a backup type is picked.

Under the gauge, a line of five numbered stages, each a node in the indicator colours (open lit in the theme colour, working pulsing, done green, failed red, cancelled yellow as the gauge's bar, skipped dashed) with its title and a line of text, left out while the stage waits on an earlier one (the title alone); while the drives' state is unknown (no status yet, or No answer) every stage after Backup type waits:

| Stage | Holds |
| --- | --- |
| Backup type | Two chips, External drives and VMs/LXCs, the picked one filled and lit (on the light theme only its text turns black; the hollow one keeps its grey); the other is off while a job runs, and a running or just shown job picks its own |
| Attach drive(s) | "Connect the backup drive(s), then continue" with a check-mark button on its right while no drive is connected. The button asks the host to scan the drives (`POST /api/backup/status`), the stage pulsing "Looking for the drives..." meanwhile; a drive found moves on to Unlock drives, none found marks the stage failed ("No backup drive(s) found") with the button still there. Done ("2 drive(s) connected") whenever a drive is connected, while a job runs, and after a job the wizard watched end, so a job picked up is never held here; a result from before the wizard opened, with its drive gone, leaves the stage asking for one |
| Unlock drives | Waits on Attach drive(s) while no drive is connected. A passphrase box and unlock button (Enter sends it too) while the connected drives are locked, and again after a wrong passphrase ("Wrong passphrase"; every drive has the same one, so a wrong one leaves them all locked); done with the box still there while another drive is locked ("1 drive(s) unlocked, 1 locked"), unless a job runs or the last job ejected it; each drive's step with its outcome while it unlocks |
| Back-up | For drives, Standard and Checksum chips and an Eject when finished switch (on to begin with), then Start (a play icon); for VMs/LXCs, Start alone. While it runs, one row per share or guest (a spinner, then its result's icon, its percent while it runs), the transfer detail ("147GiB · 93.66MB/s · 0:00:01 left") and Cancel. The result stays on the line (a cancelled one yellow), with Start again while there is something to back up to |
| Eject drives | Eject now while drives are unlocked; each drive's step with its outcome while it ejects, also during a backup's own eject phase (Eject when finished), when Back-up shows "2 of 3 drive(s) backed up". Hidden once an eject has left every drive locked (the stages before it say what was done); one that left a drive busy stays, red with its summary, over Eject now |

With VMs/LXCs picked, Attach and Unlock are hidden, and Eject too unless drives were left unlocked; the stages left are numbered in order. Under the line, Close, Back, Log and Refresh, icon only, span its width: Back closes the wizard and opens the options window's main panel again (`openBackupWizard({ onBack })`), and Log shows the job's log while lit (`is-on`), pressed again to close it, events written out as sentences, kept on its newest line unless scrolled up, with each drive scan the Attach drive(s) check button asked for written in by the wizard, as the host writes nothing for one: "Looking for drives", each drive's state and how many are connected, and, during a drive backup, each file the share's rsync changes on the drive as it happens, one line each (`  new     Photos/a.jpg`, also `updated`, `deleted` and `attrs`), the host listing the first 1000 of a share and ending it with how many more were not listed; a new job's log (the unlock after Attach drive(s)) starts with the scans written since the last job began; Refresh reads the status and the log again as the host last wrote them, asking it for nothing (no scan, no job), a spinner in its icon's place until the read lands. Every control ends on one right edge.

`BackupFlow` reads `/api/backup/status` and `/api/backup/log` when the wizard opens, after each action (a start, unlock, cancel, eject or drive scan) and on Refresh, and every second only while the host is busy (a job runs or holds the job lock, a job has ended but the status is still the one it wrote when it began, as the host writes the drives' state after a job only once its lock is gone (its `STATE` the job's name, not `idle`; given up on after 15 s), a job asked for has not begun, or a scan is awaited); idle, it reads nothing. Until that status lands, each drive's outcome in the job's attach or detach phase (`@POOL`) stands in for its state, so an unlock or eject shows its result as the job ends. It reads the log's events into a job model and works out the stage: `loading` (until the host has written a status; with none the API asks it for a scan), `offline`, `running` (also a job asked for that the host has not begun, given up on after 20 s as an exception), `finished`, `ready`, `locked` or `nodrives`. A job goes on when the wizard closes, and a wizard opened later reads the whole log and picks it up. A start while another job runs is refused by the API and shown as a notice; a second press while a start is on its way sends nothing. A failed read is reported once as Not connected, the gauge saying No answer until the API answers again.

### Network icon and Wi-Fi selector

A Pi's top bar has one icon on its right, its network icon (`wifi_anchor`, a `.nav-icon`, drawn by `WiFiNavIcon` in `wifistatus.js`; the server's bar has none). It shows how the Pi is connected: an Ethernet connector (`fa-ethernet`) while the Pi has an address on its wired LAN (`LINK|ethernet`), else the signal of the Wi-Fi network it is on as one to three bars (`fa-wifi-1`, `-2`, `fa-wifi`; three from 67%, two from 34%), the hotspot's tower while it is a hotspot, or Wi-Fi crossed out (`fa-wifi-slash`) on no network or when the Pi did not answer. It reads the Pi's status (`wifistatus`) once as the page loads, the shared top bar spinner (`.right-nav-spinner`) in its place meanwhile, and again only when pressed. Pressed, the Ethernet connector opens a menu under it (`wifi-menu`, level with the bar's right edge as the room status menu) reading "Ethernet connected.", and reads nothing; any other icon opens the Wi-Fi selector, whose every status read (on opening, on Refresh, and the answer after a change) redraws the icon, a read that got no status crossing it out.

The Wi-Fi selector is `wifisel__prompt` (`wifisel.js`, `styles/wifisel.css`; loaded on demand through `loadWiFiSelector` in `main.js`, never on the server page), the LAN Scanner's size, titled WIFI. It manages the Pi's Wi-Fi as a phone's settings do, and on a new Pi, whose hotspot the page is reached on, it is how the Pi first joins the Wi-Fi. From the top:

- **Card**: what the Pi is on, in the theme colour, its icon in a lit circle: the saved network with "Connected · <address> · <signal>%" (its bars as the icon), Hotspot "<name>" "Sharing at 192.168.10.1", "Switching networks..." while a join runs, or "Wi-Fi off".
- **Use as hotspot**: a `ToggleSwitch` set to the mode the Pi reports, on for the hotspot, with a line under its name (what the hotspot shares, or that the Pi joins a network below). On starts the hotspot (`apd`); off leaves it for the saved network (`wifijoin` with no settings), or with none saved says to pick one and stays on. Locked (greyed) until the Pi has said its mode, while it switches, with its Wi-Fi off, and while a change runs.
- **List**: one row per network name (the strongest access point's signal, channel and security, every band heard; a hidden network is left out), the one in use first, then strongest first, equal signals by name, then Add network. A row leads with its signal as one to three bars (`fa-wifi-1`, `-2`, `fa-wifi`; three from 67%, two from 34%) with a lock on a secured one, then its name over a line: Connected (the row lit and inert), Saved, Secured, Open, or, greyed and inert, why the Pi cannot join it, as its client profile is WPA-PSK on 2.4 GHz only (5 GHz only, Enterprise, Open network, WPA3 only). In hotspot mode the radio cannot scan, so the list is the scan the Pi kept before the hotspot started, under "Scanned before the hotspot started, 14 min ago"; with none, the Pi's reason shows in its place. "Scanning...", "Scan failed" (red, reported through `error.js`) and "No networks found" show while the list has no rows.
- **A network's page**: a tap on a row shows it in the list's place: its bars, name, four chips (Signal as a word and a percent, Security, Channel, Band), a password box with a show button (its placeholder "Saved password" for the saved network) and Connect; Add network asks for the name too. Connect (or Enter) refuses an empty name, a name over 32 bytes and a password outside 8 to 63 characters, in red under the box; the saved network's box may be left empty to rejoin it with its own password. On the hotspot the page moves the switch to off, as joining ends the hotspot. Back goes back to the list.
- **Buttons**: Close (✕), Back (←, on a network's page only, back to the list; the list has none, as the selector opens over the page alone) and Refresh (scans again, a spinner in its icon's place).

Every change asks first, over the window in the lists window's dialog style: a title (JOIN NETWORK or START HOTSPOT), "Network will disconnect" in yellow, what will happen and how to reach the Pi again, then Cancel (✕, or Escape) and Join or Start; a cancelled switch goes back. Then the change's progress stands in the dialog's place: the shared button spinner (`.btn-spinner`) while the command is sent (`wifijoin` with the URL-safe base64 of the UTF-8 `NAME|$|PASSWORD`, or `apd`), then while the selector waits for the Pi to answer again (`wifistatus` every 3 s from 6 s on, each read given up after 8 s, up to 150 s for a join and 60 s for the hotspot), with the seconds left and Close (✕), which stops waiting and closes the window. A `joining` answer keeps it waiting. The Pi on the network asked for is Done ("Joined "Garage" at 192.168.1.37."; the hotspot "Hotspot On"); on another is Not Connected ("Could not join "NETGEAR47": the Pi is back on its hotspot "Bedroom". Check the password and try again.", as `netmode.sh join` puts the old network and mode back). No answer in time hands the user on (an info icon): a join from the hotspot ("Hotspot Stopped": connect this device to the network and open `http://<host>.home`), a hotspot start ("Hotspot Started": join it and open `http://192.168.10.1`), or a join this device cannot see ("No Answer"), each with the Pi's page as a link. OK reads the list again, or after a hand-off closes the window.

The selector reads everything through `/api/svrcmd` as a Server window command would, each command in its own `ram/<command>.out.save.txt`: `wifilist` (the status lines, then the scan) when it opens and on Refresh, `wifistatus` (the status lines alone) while it waits. Their lines are listed in `../README.md`, *Networking*.

### HVAC button

APT's HVAC button shows what the thermostat is doing as three icons and no text: a flame, a snowflake and a fan, in the button's own text colour while nothing runs (white, or black with the light theme). Every room status read (`<room>status`, every 10 s) hands its `HVAC` field to `onRoomStatusHvac()` in `main.js` (passed to `RoomStateManager` as `onHvac`), which `hvacButtonState()` decodes into `off`, `heat`, `cool`, `fan` or `error` and `showHvacState()` draws: the flame orange while heating and the snowflake blue while cooling, as the thermostat window lights its mode, the fan green while it runs alone, as the window's blower but not turning, and on an error, a sensor fault or a failed room status read, a red alert in the fan's place. The colours are the `.hvac__icon` rules at the end of `styles/thermo.css`. Pressing it opens the temperature and thermostat window.

### Temperature and thermostat window

The HVAC button opens `temp__prompt` (`thermo.js`, `styles/thermo.css`): two panels drawn as `.btn-group`s, flat with the bathroom settings' thin grey edge, over a row of three buttons (`--window-button-height` tall, 70 px, with the bathroom settings' 22 px icons), in a window 495 px tall (the panels' 425 px plus the buttons, so the panels keep their height whatever the buttons'): the thermometers and the Up / Down buttons stretch to take the height the rest leaves (the fill's gradient is sized to its tube with container units), with every space in the window, between and inside the panels, one `--thermo-gap`.

- **Humidity/Temperature**: two thermometers, humidity on the left, and the room they read ("Source: Bedroom"), chosen apart from the room on screen. The Source line is a button whose menu lists the rooms whose config has a `climate` (`climateRoomConfigs()` in `main.js`; the living room reads the thermostat's one-line status, the bedroom `roomth`), each with its name and icon, the source itself left out as the room selector leaves out the room on screen; a pick reads that room at once and is kept in `localStorage` (`thermo-source`), as the room on screen is. With none kept, or a kept room that no longer has a `climate`, the source is the first such room in `ROOM_CONFIGS` (the living room). A missing reading, or the thermostat's `NA`, shows `--`.
- **Thermostat**: the setpoint on a dot-matrix display ("72°" in 7 px black dots on the light theme colour, drawn from a 5 × 7 glyph table), the mode's and the blower's boxes, and Up / Down. The mode's icon is a flame lit orange while heating, a snowflake lit blue while cooling, or red over "Fault" while the sensor has one; the blower's is green and turning while G is closed, with the fan mode under it. Pressing the mode's box opens the **Mode** menu (Heat, Cool, Off) and the blower's the **Fan** menu (Auto, On): static rows, and the menu opens only after a fresh status read (the Refresh spinner turns meanwhile), its dot set on the choice in force only: green while it runs (the furnace for Heat, the AC for Cool, the blower for Auto or On), yellow while it is idle, and always yellow for Off; a choice is sent, then the status read back. The boxes are drawn by `dropdownButtonTemplate()` and flattened in `thermo.css`. A setpoint press shows at once and is sent through `requestThrottle` at most every 600 ms, the last always; a press still waiting is sent when the window closes. With no status read the display shows `--°` and Up / Down are off.
- **Buttons**: Close, Refresh (a spinner in its icon's place while the window reads) and Settings (a cog).
- **Settings**: stands in the panels' place, and opens on the status each time. On top, an HVAC Setup title, then under it the bordered **Display** panel, on the grey behind the colour prompt's swatches: 8 of the thermostat's 15 text colours (White, Red, Orange, Yellow, Green, Cyan, Blue, Magenta) as a row of swatches in the colour prompt's style (`.color-swatch`), the one set on the display larger (read from `lr-thermo1_color` on opening and on Refresh; none is larger while another colour is set through the API). A swatch is marked at once and sent, then the read-out on show is read again; a refused colour is reported and the swatches go back to what the thermostat kept. The last circle in the row is **Brightness**: it reads the level (a spinner in the sun's place), then opens a 0–255 slider under it for the display's resting level (`lr-thermo1_backlight`), sent through the queue at most every 250 ms while dragged, the release value always; a failed read is reported and the slider stays shut. Under the panel, a log box (its title over the text on plain black, long lines wrapped) showing `lr-thermo1_status` or `lr-thermo1_log`, the log opening on its newest line. The title is a button, STATUS or SYSTEM LOGS in capitals, whose menu of one row switches to the other. Under the box, Close, Back (to the panels) and Refresh in the same row and at the same height as the main buttons.

One window-open read is `lr-thermo1` (and `roomth` when the bedroom is the source). Every thermostat request joins one queue (`picoRequestQueue()`), and a failure is reported through `error.js`: offline as Not connected, a refusal (a setpoint out of range, cool while the sensor has failed) as an exception.

### Room group

The third group's legend shows the current room's icon and name, and its grid is the room's own template (next section). Switching rooms closes any open menu, swaps the grid, saves the choice and restarts the room status.

## Rooms and devices

Each room is a module of its own that exports its config (`LIVING_ROOM_CONFIG` in `livingrm.js`, `BEDROOM_CONFIG` in `bedrm.js`, `BATHROOM_CONFIG` in `bathrm.js`): a key, a name, an icon, a volume target, a grid template and `climate`, where the temperature window reads the room's temperature and humidity (`{ target, cmd, fields }`: a command and the places of the two in its `~` reply), or null for a room with no sensor. A room with a `climate` is listed in the temperature window's Source menu, so a new room with a sensor needs only its `climate` set. The module also holds the room's button listeners, its menus and its windows, and `main.js` only collects the three configs into `ROOM_CONFIGS`. The key names the room's API commands: `<key>status`, `<key>on`, `<key>off`, and device commands go through `<key>xmit`.

The grids are built from `dropdownButtonTemplate()` and `gridButtonTemplate()` in `utils.js` and `powerButtonTemplate()` in `dropdowns.js` (with `powerListeners()` for its handlers and `spinnerIds()` for a menu button's label and spinner). The Pixels and APT groups and the text scroller in `main.js`, and the Server window's option panels in `server.js`, are built from the same two; both take an optional `buttonClass` (`svropt_button`, `button__sml`), and a button may have an icon, a label or both. The windows' own buttons (log, camera, bathroom settings, temperature, Pixels, bed, colour prompt, About, upload, lists, password and Wi-Fi prompts) are drawn with `gridButtonTemplate()` too, apart from their Close and Cancel buttons, every one an icon-only ✕ drawn by `closeButtonTemplate()`, which calls the `onClose` it is given. One kind stays written out: the bookmark edit window's other buttons, whose icon class sits on the button itself; each has an id. The volume buttons, their handlers, the subwoofer mode and the volume popup are shared by the two rooms with an amp and live in `volctrl.js` (`volumeButtonsTemplate`, `volumeButtonListeners`, `sendVolume`).

| Room | Key | Volume target | Room status reads |
| --- | --- | --- | --- |
| Living Room | `lr` | LEDwall (`lrxmit`), 0–100 | Floor Lamp, Floor Accent, Desktop PC, Stereo System |
| Bedroom | `br` | `brpi`, 0–192 shown as % | Desk Lamp, Bed Lights, RetroPi TV, Vintage Macs, Bedroom TV, Bedroom PC, Audio System |
| Bathroom | `bthr` | none | Ambient Light, Accent Lights |

### Living Room

| Button | Opens | Device / command |
| --- | --- | --- |
| Lamp | On / off switch + brightness slider | Pico living room lamp `wl1_dual` (`lrmlamp1`, 192.168.1.18:4000) |
| Desktop | On / off switch | `wkststate`: ping, then the PC power relay |
| Ceiling | On / off switch | `clr1` |
| Volume − · mute · + | Volume popup | `voldwn`, `volmute`, `volup` on the stereo amp |
| −5% · +5% | Volume popup | `voldwnc`, `volupc`; in subwoofer mode `subdwn_fast`, `subup_fast` |
| Stereo | On / off switch | `hifistate` |
| Volume | Volume popup | `voldisplay`; sends nothing in subwoofer mode |
| Inputs | Input list, live one green | `curinput`: Auto, USB, Phono, Optical, Coaxial, Aux |
| More… | Subs Gain, Low Cut, vLimiter | `curhpfvollim`, `togglehpf`, `vlimit`; Subs Gain turns the volume and ±5% buttons red and sends `sub…` |

### Bedroom

| Button | Opens | Device / command |
| --- | --- | --- |
| Bed | Adjust (up / down window), Colors, Cycle, Sweep, Rainbow, brightness | `bed_leds…` and `bed_adj…` codes on the bedroom transmitter |
| Relax | Relax sounds, the playing one marked | `relaxmenu`, `relax`, `relaxstop` on the Bedroom Pi |
| Dresser | On / off switch | `brlamp1` |
| Volume − · mute · + | Volume popup | `vol…` on the Bedroom Pi amp |
| TV | On / off switch | `brtv` |
| Audio | On / off switch | `ampstate` on the Bedroom Pi |
| PC | On / off switch | `brpc`: ping, wake-on-LAN, sleep |
| Macs | On / off switch | `brmacs` |
| Inputs | Input list, live one green | `inputstate`: USB, Coaxial, Optical, Aux |
| RetroPi | On / off switch | `retropi` |

### Bathroom

| Button | Opens | Device / command |
| --- | --- | --- |
| Accent | Brightness slider over Stay On / Automatic / Keep Off, active one green (Keep Off yellow, and Automatic while the light is off) | `bthr-light1_accent_menu` (level~mode~state), `bthr-light1_accent_set_<n>`, `bthr-light1_accent_mode_set_<0–2>` |
| Ambient | Stay On / Automatic / Keep Off for the main light, active one green (Keep Off yellow, and Automatic while the light is off) | `bthr-light1_main_menu` (mode~state), `bthr-light1_main_mode_set_<0–2>` |
| Settings | Motion sensor settings window | See *Bathroom light* |

The bathroom is left out of `lightson`; `lightsoff` (APT's All Lights off) sends it `bthr-light1off`, both lights' off command, which the light itself turns into Keep Off for a light in Stay On and into off for a light in Automatic, leaving it in Automatic. APT's All Rooms (`allon` / `alloff`) switches it with the other rooms: on sets both lights to Stay On, off sends both `bthr-light1off` as All Lights off does. APT's Room on (`bthron`, while the bathroom is the room on screen) also sets both lights to Stay On, which lights them at once, and Room off (`bthroff`) sends both `bthr-light1off` as All Lights off does. A light switched to Keep Off stays off, through motion, until its mode is changed.

## Bathroom light

The bathroom's one device is the BathroomLight, a Pico W on 192.168.1.21:4000 (`bthrlight1` in the API's address table, firmware and its own API reference in `../pico/BathroomLight/`) driving two lights and a C4002 mmWave motion sensor: the **accent** light (the Pico's LED0, a dimmable PWM LED) and the **main** light (LED1, on / off only). Each light has its own mode, its own trigger distance (motion within it turns the light on) and its own off delay (nobody detected for that long turns it off), and the accent has a fade time, how long its every fade on and off takes. Presence hold is always on and not adjustable: anyone within the farther of the two distances, moving or still, keeps every light that is on lit, so the main light stays on until you walk past the accent's distance. All of its controls live in `bathrm.js`, styled by `styles/bathrm.css`.

- **Accent** opens on one `bthr-light1_accent_menu` read, which the API answers as `level~mode~state` from three Pico calls. The level is 1–255: where the light is (or is fading to) while it is on, and where it will come on while it is off. The slider is an ordinary `slider` row, so the light gets at most one level every 120 ms while it is dragged and the release value always lands last. Under it, the modes: Stay On (2), Automatic (1), Keep Off (0), the one in force green, or yellow for Keep Off and for Automatic while the light is off (nobody within its distance); a row sends `bthr-light1_accent_mode_set_<n>`.
- **Ambient** (the main light's button) reads `bthr-light1_main_menu` (`mode~state`, two Pico calls) and draws the same three rows, marked the same way, sending `bthr-light1_main_mode_set_<n>`; it has no slider.
- **Room status** reads `bthr-light1_states`, `accent~main` as 1 or 0, which reports where a fade is heading from the moment it starts, and lists the main light as Ambient Light, then the accent as Accent Lights; the room is on while either is.
- A mode change (a menu row, Room on, All Rooms on, or an off command switching a light out of Stay On) clears the light's zone and its off delay countdown, so a light switched to Automatic goes dark until the next movement within its distance.
- In Automatic, an on command (`bthr-light1on`, `bthr-light1_accenton`, `bthr-light1_mainon`) turns a light on only while someone is within its distance, so a short-reach main light can stay off when the room is switched on from further away. An off command (`bthr-light1_accentoff`, `bthr-light1_mainoff`, `bthroff`, `lightsoff` and `alloff`) switches a light in Stay On to Keep Off, and in Automatic fades the accent off, switches the main light off and clears each light's off delay countdown, so the next movement within a light's distance turns it on again.

### Settings window

`bathroomSettingsPrompt()` opens a centred window, 302 px wide so its boxes end level with its row of three buttons, filled from one `bthr-light1_config` read (`accent range~accent delay~accent mode~main range~main delay~main mode~accent fade`). The settings sit in two boxes (`BTHR_GROUPS`): Ambient Light (the main light) and Accent Lights, each titled and holding its distance and off delay; the Accent Lights box also holds the accent's fade time, a row of five dots in the colour prompt's swatch style (`.color-swatch`), grey, the one set larger in the sliders' fill colour (`BTHR_FADE_TIMES`). Every slider runs 0–1000 and maps to its value as `min × (max ÷ min)^(position ÷ 1000)` (`bthrValueFromSlider()`), so each step is the same share of the value; a value set outside the slider's range shows as it is, with the thumb at the nearer end. The window is centred on whole pixels with `round()` where the browser has it, as the Pixels and thermostat windows are: on a half pixel a slider's fill, its thumb's wide box-shadow, can leave a light line along the slider's bottom edge. Each change is sent on release and confirmed in the title for 3 s ("Ambient off delay: 1 min 38 s"); errors show there in red, and "Light offline" stays while the settings are greyed out.

| Setting | Control | Range | Command |
| --- | --- | --- | --- |
| Accent / Ambient: Turns on within | Slider on an exponential curve (inch steps near the sensor; halfway is 22 in) | 4 in – 10 ft (10–305 cm; the light takes up to 490), shown in inches under 3 ft, else in feet | `bthr-light1_accent_range_set_<n>` · `bthr-light1_main_range_set_<n>` |
| Accent / Ambient: Off delay | Slider on an exponential curve (1 s steps at the short end; halfway is 1 min) | 1 s – 1 h | `bthr-light1_accent_delay_set_<n>` · `bthr-light1_main_delay_set_<n>` |
| Accent: Fade time | Five dots, shortest first; a press marks its dot at once and sends it, the dot set already included, and a refusal puts the mark back. The light then shows the fade: from where the accent is (or is heading), it fades off when on or in to its on level when off, holds 0.6 s and fades back, without its on state ever changing | Short, Medium, Long, Very Long or Extra Long, named beside the dots and in the title ("Accent fade time: Extra Long"): about 1, 2, 3, 5 or 15 s from off to full (1–5 on the light) | `bthr-light1_accent_fade_set_<n>` |

The window is titled BATHROOM with the bath icon (see *Window titles*); a change or error stands in the title's place as typed, light grey or red. The Log and Sensor buttons turn it into a log box twice as wide (680 px), filled from `bthr-light1_log` or `bthr-light1_sensor`, with Close, Back and Refresh (reads the same read-out again) under it, in that order. The window's title then names the read-out with its icon (LIGHT LOG, SENSOR STATUS), and the box's text wraps; the two log boxes share the `.pico-logbox` rule in `main.css`. Every request from the window waits for the one before it (`bthrRequest()`, a `picoRequestQueue()`), because the Pico serves one request at a time.

### API commands

`bthrXmit()` in `controller.js` maps each command to a Pico call `http://192.168.1.21:4000/api?<cmd>,,<value>~` from `BTHR_PICO_CODES`, and the menu reads in `BTHR_MENU_READS` to several calls in turn. The log and status replies keep their line breaks; the rest are single values. A `_set` value has to be a whole number from 0 to 9999, checked by `sendPicoCode()` before anything is sent, or the answer is `bthrXmit: non-numeric value` or `bthrXmit: out-of-range value`; ranges within that are the Pico's to check. Setting names hold no `_set` (`range`, `delay`), which would split them early.

| Website command | Pico call | Reply |
| --- | --- | --- |
| `bthr-light1on` · `off` | 18, 1 · 18, 0 | Both lights, each by its own mode: `accent~main` states after |
| `bthr-light1_states` | 18, 2 | `accent~main`, 1 on, 0 off |
| `bthr-light1_accent` | 2, 2 | Accent brightness 1–255 |
| `bthr-light1_accent_menu` | 2, 2 then 8, 13 then 2, 4 | `level~mode~state` |
| `bthr-light1_accenton` · `off` | 2, 1 · 2, 0 | Level the fade ends at |
| `bthr-light1_accent_state` | 2, 4 | 1 on, 0 off |
| `bthr-light1_accent_set_<n>` | 3, n | Level set, or the kept on level |
| `bthr-light1_mainon` · `off` | 14, 1 · 14, 0 | Main state after, 1 or 0 |
| `bthr-light1_main_state` | 14, 2 | 1 on, 0 off |
| `bthr-light1_accent_mode` · `_range` · `_delay` · `_fade` | 8, 13 · 5 · 7 · 19 | One setting |
| `bthr-light1_main_menu` | 8, 17 then 14, 2 | `mode~state` |
| `bthr-light1_main_mode` · `_range` · `_delay` | 8, 17 · 15 · 16 | One setting |
| …`_set_<n>` of those | 13 · 5 · 7 · 19 / 17 · 15 · 16, n | The new value: mode 0–2, range 1–490 cm, delay 1–9999 s, fade 1–5 (a fade time set also shows the fade on the light) |
| `bthr-light1_motion` | 2, 3 | 0 nobody, 1 still, 2 moving |
| `bthr-light1_config` | 8, 0 | `accent range~accent delay~accent mode~main range~main delay~main mode~accent fade` |
| `bthr-light1_reset` | 12, 1 | Defaults (150 cm / 30 s, 30 cm / 15 s, both Automatic, fade 3), as `_config` |
| `bthr-light1_log` · `_log_set_<n>` | 9, 0 · 9, n | Rolling log, all or newest n lines |
| `bthr-light1_status` · `_sensor` | 10, 0 · 10, 1 | Status text, plus the sensor's stored settings |

Errors come back as text with HTTP 200: a reply starting `commonAPIRequest exception` means the light is offline, `commonAPIRequest: invalid response` means it refused the value, and `bthrXmit:` or `executeMain:` means a bad command.

## Node API

The API is one Express 5 app (`nodeapi/server.js`) listening on 127.0.0.1:3000 behind lighttpd, run as `nodeapi.service` from `/opt/nodeapi`. Its dependencies are `express`, `express-validator`, `jpeg-js` and `pngjs`; it also needs `ping`, `wakeonlan`, `nmap` (through `sudo`) and `ffmpeg` on the host.

### Routes

| Route | What it does | Answers |
| --- | --- | --- |
| `GET /api?action=&arg=&var=` | A command. `action=main` goes to `executeMain(arg, var)`; `action=leds`, or `main` with `arg=leds`, goes to the LED hosts | JSON: a string, or an object for a room status, the weather and a site lookup |
| `GET /api/read?file=` | Reads `ram/<file>.txt` for any name holding `.save` (saved state and command output) except the passfiles in `UNREADABLE_FILES` (`bkppwd.save`, `fusearch.save`); any other name answers 404 | The text as a JSON string, the last 64 KB of it |
| `POST /api/write?file=` | Writes the body (text, up to 5 MB) to `ram/<file>.txt`, replacing the file | 200 with no body |
| `POST /api/upload?action=` | Chunked upload: `start`, `chunk`, `finish`, `abort` (`upload.js`) | JSON per step |
| `GET /api/camera/<name>` | Live fragmented MP4 of a camera (`camstream.js`) | A stream, with `X-Camera-Codec` and `X-Camera-Rotation` headers |
| `GET /api/netscan` | A LAN scan for the LAN Scanner panel, as it happens (`netscan.js`) | A stream of JSON lines, one event per line |
| `GET /api/svrcmd?cmd=&out=&arg=` | Runs a Server window command (`svrcmd.js`) as `executeMain()` would (`server <cmd>`, or on a Pi `wifijoin <arg>`, the Wi-Fi selector's join) and follows its output file, `ram/<out>.txt` (only `<name>.out.save` names), sending the run as it grows. A request for the command already running on that file joins its run (every event so far, then the live ones), and one for another command waits until the file is free | A stream of JSON lines: `{"type":"waiting","command":…}` while it waits, `{"type":"start"}`, `{"type":"text","text":…}` (whole lines), then `{"type":"done","code":<exit code>}` or `{"type":"error","message":…}` |
| `GET /api/backup/status` | The backup pools' state from the host's `ram/bkpstatus.save.txt` and the job holding `ram/bkpjob.lock` (`backup.js`); with no status file yet a scan is asked for | `{ running, state, updated, pools: [{ name, state, lastBackup, shares }] }`, `updated` null until the host has written it |
| `GET /api/backup/log?id=&offset=` | The running or last backup job's log, `ram/bkplog.save.txt`, from `offset` on, whole lines only (256 KB at most). Each job's log is a new file with a new `id` (its inode); asked for another `id`, or past its end, the answer starts over with `reset` true | `{ id, offset, size, reset, text }` |
| `POST /api/backup/<action>` | Starts `attach` (the passphrase as a text body, written to `ram/bkppwd.save.txt` mode 600), `standard`, `checksum`, `standard_eject`, `checksum_eject`, `vms`, `detach`, `cancel` or `status`: the host's `bkp_<action>` trigger. A job is refused while another runs | `{ result: 'started', action, requested }` (epoch ms, which the job's `@JOB` line does not precede), `{ result: 'busy', running }`, or `{ result: 'idle' }` for a cancel with nothing running |

Every query value has to match `[A-Za-z0-9_.#%@&-]*`, or the route answers 400 with the validation errors; this is why the UI sends free text (LED messages, URLs, Wi-Fi settings) as URL-safe base64 with `@` for `=`. A file name holding `..` is refused. A command that fails answers its error as text under HTTP 200; only an exception in the route itself answers 500.

### Modules

| Module | Exports | What it does |
| --- | --- | --- |
| `server.js` | (entry) | The app, the three core routes, query validation, `safePath()` |
| `controller.js` | `executeMain` | Command dispatch, the room transmitters and Picos, room scenes and room status, server commands |
| `ledparser.js` | `OPCLEDparser` | Sends an LED command to every host in `ledHosts` (`opts.json`) at once through one queue per host: one request in flight per host, and a newer brightness (`fc_set`) or scene command replaces the waiting one of its kind, so the last value always lands. `fc_set` and `hex` answer `OK` at once; other commands wait up to 1.5 s and answer `OK` or `No answer from <names>`. `fc_leds` answers with the first host's level. `fc_host_list` answers the hosts as `[{ url, name }]`, and `fc_host_status` and `fc_host_set_<n>`, with the host's name as `var`, are the Pixels window's: the first passes on the host's own `fc_status` once checked (`{ effect, state, color, brightness }`, state `off` · `active` · `paused` · `color`), the second sets its brightness and answers `OK`; both answer `No answer from <name>` when it does not. Server-only: the Pis install `rpi/ledparser.js` over it |
| `weather.js` | `runWeatherWidget` | Open-Meteo reading for the place in `weather.json`, cached 5 minutes: `{ location, temperature, condition, humidity, timeOfDay, lastUpdated }` |
| `sitelookup.js` · `favicon.js` | `runSiteLookup` · `runFaviconLookup` | For a new bookmark: a page's title and its favicon as a 24 × 24, 32-colour PNG in URL-safe base64; `{ title: "", icon: "" }` on any failure |
| `netscan.js` | `registerNetscanRoutes` | `GET /api/netscan`: one scan of 192.168.1.0/24, streamed as JSON lines (`application/x-ndjson`) as it happens: `{"type":"start","range":…}`, then `{"type":"host","host":{ key, ip, hostname, vendor, mac, online, tracked, ssh }}` per host, sent again under the same `key` whenever it changes, then `{"type":"done"}` or `{"type":"error","message":"Network scan failed: …"}`. The names in `trackedHosts` (`opts.json`) are resolved and checked at once (key `tracked:<name>`): SSH first (an `SSH-` banner on port 22 within 1.5 s: `ssh: true` and up), then, when SSH does not answer, a ping (`ping.js`); each is sent the moment its check ends, a name that does not resolve as offline with `ip` null. `nmap -sn` runs beside them (60 s at most); when it is done each host it found is sent (key `ip:<address>`, unchecked, `ssh: false`), a tracked one again with nmap's address, MAC and maker and up, as nmap saw it. `vendor` and `mac` are null when nmap did not report them. An nmap failure is sent as the `error` line once the tracked hosts are. A request made while a scan runs joins it: it is sent every line so far, then the live ones |
| `svrcmd.js` | `registerSvrCmdRoutes` | `GET /api/svrcmd`. Every user goes through this one API, so it keeps one run per output file (`activeRuns`, a `CommandRun` each, which keeps every event it has sent): a request for the command running on its file joins that run and is played its events so far, so two users pressing the same command share one run on the host; a request for another command on a file in use (the Archive's attach and detach share `regions.out.save.txt`) is sent `waiting` and starts once that run ends, so no run's output is emptied while someone reads it. A run starts the command through `executeMain()` without waiting on it (the server's trigger file, or the Pi's `servercmds.sh`) and every 250 ms reads what was added to the output file since its last read (`OutputTail`: a file emptied or replaced for a new run is read again from its start). The host writes each run between `@START|<command>|<epoch ms>` and `@END|<command>|<exit code>|<epoch ms>` lines; the run read is the first whose `@START` names the command at or after the run's start, so an earlier run left in the file is skipped. It sends new whole lines as they appear and `done` at `@END`; `error` when the controller says the command could not be run, when it has not begun after 120 s, when a newer run (one started by hand) replaces it, or after 30 minutes. A run is followed to its end even when every page has gone, and a command asked for runs even when its page goes while it waits |
| `options.js` | `LED_HOSTS`, `LED_SHUFFLE`, `RELAX_SOUNDS`, `TRACKED_HOSTS` | The lists in `opts.json`, read once when the API starts (see *API lists*) |
| `ping.js` | `localPing` | One ping (`"1"` answered, `"0"` not), for `controller.js` (the PCs' power state) and `netscan.js`; its own module, as the Pis replace `controller.js` |
| `upload.js` | `registerUploadRoutes` | Appends 1 MB chunks to a `.part` file under `/mnt/upload/.part` and renames it into `/mnt/upload` on finish; 1 GB per file, 8 uploads at once, executable types refused, abandoned uploads swept after 30 minutes |
| `backup.js` | `registerBackupRoutes` | The backup wizard's routes (`/api/backup/…`, above): reads the files the host's `tank-backup.sh` jobs write into the RAM disk (`bkpjob.lock`, `bkpstatus.save.txt`, `bkplog.save.txt`, its events listed in `../README.md`, *Backup jobs*) and starts a job by dropping its `bkp_*` trigger, apart from `/api/svrcmd` |
| `camstream.js` · `fmp4.js` | `registerCameraRoutes` | One `ffmpeg -c copy` per camera in `CAMERAS` (`doorway`: `rtsp://doorway.home:8554/cam`), started by the first viewer, shared by the rest and stopped 5 s after the last leaves. It sends one MP4 fragment per frame and keeps the last two groups of pictures, so a viewer joining a running relay starts at once; `camera.js` plays 1 s behind live. `fmp4.js` cuts the stream into boxes and reads the codec, keyframes and rotation |

### API lists

`nodeapi/opts.json` holds the API's lists, read once by `options.js` when the API starts, so a change to it takes a restart of `nodeapi.service` (every deploy restarts it). It is deployed with the API, to `/opt/nodeapi` on the automate server and on every Pi, so each device reads its own copy. JSON has no comments: the lists are described here and in `options.js`. A pair is `[value, name]`, laid out in two columns; a pair without a name is named by its value. A list missing from the file is empty and logged, and a file that cannot be read leaves every list empty, so the rest of the API still starts.

| List | Rows | Read by |
| --- | --- | --- |
| `ledHosts` | `[url, name]`: `["http://192.168.1.12:80", "LEDwall"]` | `ledparser.js` on the server: every LED command, and `fc_host_list` for the Pixels window |
| `ledShuffle` | An effect command: `"miami"` | The server's `ledparser.js` for Shuffle, and each LED Pi's `rpi/ledparser.js` when it is asked to shuffle on its own |
| `relaxSounds` | `[command, name]`: `["rain-2", "Rain #2"]` | `brpi/config/custom.js` on the Bedroom Pi: the Relax menu's rows, and the check that a sound asked for is listed |
| `trackedHosts` | A host name: `"ledwall.home"` | `netscan.js`: the hosts every LAN scan lists, up or down (each once, whatever its case) |

### Commands

Device addresses are in one table at the top of `controller.js`, `IP_ADRS`: `lrthermo1` 192.168.1.3 (the SmartThermo), `lrxmit` .12 (the LEDwall), `desk` .14, `brpi` .15, `brpc` .17 (with its MAC for wake-on-LAN), `lrmlamp1` .18 and `bthrlight1` .21.

`executeMain(baseWWW, arg, var)` switches on `arg`. For the three `…xmit` commands `var` is split at `_set`, so `wl1_dual_set_120` reaches the room as `wl1_dual_set` and `120`.

| `arg` | `var` | What it does |
| --- | --- | --- |
| `lrxmit` · `brxmit` · `bthrxmit` | a device command | `lrXmit()`, `brXmit()`, `bthrXmit()`: one device of that room |
| `lrstatus` · `brstatus` · `bthrstatus` | | Reads the room's devices and the thermostat together: `{ roomState, devices: [{ name, value, status }], HVAC: { running, sensor, reply } }`; the room is on when any device is, the thermostat aside (see *Living room thermostat*). A read is shared (`sharedRoomStatus()`) by every page asking for that room while it runs and for 2 s after (`ROOM_STATUS_REUSE_MS`), so several open pages read the devices once; any other command drops the shared reads, so the next one sees what it changed |
| `lron` · `lroff` · `bron` · `broff` · `bthron` · `bthroff` | | The room's scene, fired without waiting; answers `OK`. `bthron` sets both bathroom lights to Stay On, `bthroff` sends them `bthr-light1off` |
| `allon` · `alloff` | | The living room, bedroom and bathroom scenes together; `allon` sets both bathroom lights to Stay On, as `bthron` does |
| `lightson` · `lightsoff` | | Both lamps, the dresser lamp and the bed lights; off also turns off both bathroom lights (`bthr-light1off`) and stops the LED pixels |
| `lrlightson` · `lrlightsoff` | | The living room lamp's first channel |
| `brpi` | a command | Passed straight to the Bedroom Pi (`ampstate`, `inputstate`, `vol…`, the input names) |
| `relax` | a sound | Plays it on the Bedroom Pi, turns the TV off and sleeps the bedroom PC |
| `relaxmenu` · `relaxstop` | | The sound list as menu rows, or stop |
| `weather` | | `runWeatherWidget()` |
| `sitelookup` | a URL, base64 | `runSiteLookup()` |
| `server` | a command name | Drops an empty `ram/<name>.txt` trigger file for the host's shell side to act on, which writes the command's output to its own file (`ram/<name>.out.save.txt`, or the one its row in file-monitor's `outputRoutes` names) |

**Living room (`lrXmit`).** The stereo commands are codes sent to the LEDwall at 192.168.1.12 (`extcom`): power (`hifistate`, `…on`, `…off`), inputs (`usb`, `aux`, `phono`, `coax`, `opt`, `autodac`, `curinput`), volume (`volup`, `voldwn`, `volupc`, `voldwnc`, `volmute`, `voldisplay`), `vlimit`, `togglehpf`, `curhpfvollim` and the subwoofers (`subup`, `subdwn`, `submute`, `subup_fast`, `subdwn_fast`). The living room lamp is a Pico at 192.168.1.18 (`lrmlamp1`; `lrmLamp1Status()`, `lrmLamp1On()`, `lrmLamp1Off()`): `wl1_dual` reads both channels as `lamp~backlight`, `wl1_dualon` / `off` and `wl1_led1…` / `wl1_led2…` switch them, `wl1_dual_set_<n>` dims. `wkststate` pings the desktop (192.168.1.14), and its `on` / `off` press the PC power relay only when the ping says the state would change.

**Living room thermostat.** The SmartThermo, a Pico W on 192.168.1.3:4000 (`lrthermo1`), is reached through `lrxmit` from the `LR_THERMO_PICO_CODES` table, sent and checked as the bathroom light's are (`sendPicoCode()`); its commands are in `../pico/SmartThermo/docs/SmartThermo API Command Reference.md`. The setpoint is `lr-thermo1_target`, because a name holding `_set` would be split there. A refused value (out of range, or cool while the sensor has failed) answers `commonAPIRequest: invalid response`. The thermostat is not part of any scene. Every room status (`lrstatus`, `brstatus`, `bthrstatus`) reads `lr-thermo1` beside the room's devices (`roomStatusWithThermostat()`) and adds its raw codes as `HVAC` (`thermostatState()`), not as a device row, so it never turns a room's light on: `running` (0 idle, 1 heating, 2 cooling, 3 fan only) and `sensor` (0 ok, 1 starting, 2 startup lockout, 3 stale, 4 failed) as numbers, for the page to decode, or both null with the answer in `reply` when it is not a status (`commonAPIRequest exception` while the thermostat is offline); `reply` is null otherwise. The page draws it on APT's HVAC button (see *HVAC button*).

| Website command | Pico call | Reply |
| --- | --- | --- |
| `lr-thermo1` | 11, 0 | `mode~fan~setpoint~temperature~humidity~sensor~W1~Y1~G~running` |
| `lr-thermo1_temp` · `_humidity` | 2, 0 · 2, 1 | °F · %, one decimal, or `NA` |
| `lr-thermo1_sensor` | 2, 2 | 0 ok, 1 starting, 2 startup lockout, 3 stale, 4 failed |
| `lr-thermo1_relays` | 2, 3 | `W1~Y1~G`, 1 closed |
| `lr-thermo1_running` | 2, 4 | 0 idle, 1 heating, 2 cooling, 3 fan only |
| `lr-thermo1_config` | 8, 0 | `mode~fan~setpoint` |
| `lr-thermo1_target` · `_mode` · `_fan` | 8, 3 · 4 · 5 | One setting |
| `lr-thermo1_target_set_<n>` · `_mode_set_<n>` · `_fan_set_<n>` | 3 · 4 · 5, n | The new value: setpoint 50–80 °F, mode 0 off · 1 heat · 2 cool, fan 0 auto · 1 on |
| `lr-thermo1_color` · `_backlight` | 8, 7 · 6 | The display's text colour · its resting backlight level |
| `lr-thermo1_color_set_<n>` · `_backlight_set_<n>` | 7 · 6, n | The new value: colour 0–14 (saved, list in the API reference), backlight 0–255 as it looks, not PWM duty (not saved, 180 after every start) |
| `lr-thermo1_reset` | 12, 1 | `0~0~70` (off, fan auto, 70 °F; also white text) |
| `lr-thermo1_log` · `_log_set_<n>` | 9, 0 · 9, n | Rolling log, all or newest n lines |
| `lr-thermo1_status` | 10, 0 | Full status text, with every current error |

**Bedroom (`brXmit`).** Codes go to the Bedroom Pi at 192.168.1.15 (`hwcom`). A status code answers three digits, one per device, where 9 means on; each command names the digit it reads (`brlamp1` 0, `brmacs` 1, `retropi` 2). The bedroom status sends that code once and decodes all three digits from the answer (`bedroomHubStatus()`). Also `brtv`, the bed (`bed_adj_up` / `dwn` / `stop`, `bed_leds`, `bed_leds_rb` / `cy` / `sw` / `off` / `pause`, `bed_leds_set_<n>`, `bed_leds_hex_set_<hex>`) and `roomth` (temperature~humidity). `brpc` pings 192.168.1.17, `brpcon` sends wake-on-LAN and `brpcoff` asks the PC to sleep.

**Bathroom (`bthrXmit`).** See *Bathroom light* above.

## Shared utilities and components

Each feature larger than a room button is a class in its own module, and anything two modules need lives in `utils.js`.

| Module | Class | What it does |
| --- | --- | --- |
| `dropdowns.js` | (functions) | Dropdowns, `drawMenu` / `createListItem`, the menu request token, power, input, file and API menus |
| `volctrl.js` | (functions) | The amp rooms' volume buttons: `volumeButtonsTemplate`, `volumeButtonListeners`, `registerVolumeButtons`, `sendVolume`, the subwoofer mode (`subwooferVolumeEnabled`, `subwooferVolumeMode`), the volume popup (`showVolumePopup`, `clearVolumePopupTimer`) |
| `livingrm.js` · `bedrm.js` · `bathrm.js` | (functions) | One room each: config, grid template, listeners, menus and windows |
| `server.js` | (functions) | Server windows: the server page's options window and its panels (main, LAN Scanner, upload), command output window (streamed from `/api/svrcmd`), Archive password, guest Wi-Fi window |
| `pixels.js` | (functions) | Pixels window: per-host brightness sliders and links for the LED hosts the API lists (`fc_host_list`) |
| `lanscan.js` | (functions) | LAN Scanner panel of the options window: reads the streamed scan, draws and filters its rows (`lanScannerTemplate`, `openLanScanner`, `closeLanScanner`) |
| `wifistatus.js` | `WiFiNavIcon` | A Pi's network status: reads and parses the status lines (`readWiFiStatus`, `parseWifiLine`, shared with `wifisel.js`) and draws the top bar's network icon, Ethernet or the Wi-Fi signal, read at load and on a press |
| `wifisel.js` | (functions) | A Pi's Wi-Fi selector: reads the Pi's status and scan through `/api/svrcmd`, draws the card, hotspot switch and network list, and joins a network or starts the hotspot, watching the Pi until it answers; hands each status it reads to the network icon (`openWiFiSelector({ onStatus })`, `closeWiFiSelector`) |
| `backup.js` | `BackupFlow` (internal) | Backup wizard: polls the backup routes, reads the job log into a model, draws the gauge and the stages (`openBackupWizard`, `closeBackupWizard`) |
| `thermo.js` | (functions) | Temperature and thermostat window: thermometers with their Source menu, the thermostat's setpoint display, its mode and blower boxes with their Mode and Fan menus, and its Settings view of status, text colour, backlight and log (`openThermoWindow`, `closeThermoWindow`) |
| `mainmenu.js` | `MainMenu` | Main menus, theme colour (live while picking, kept on close), light-theme switch, About window |
| `roomswipe.js` | `RoomSwipe` | The room selector's cube: `roomCubeTemplate()` draws its faces, the class turns them with a swipe and hands `main.js` each turn (`onTurn`) and the rest after the last one (`onRest`) |
| `roomstate.js` | `RoomStateManager` | Room status light, 10 s refresh, device dropdown; hands each read's `HVAC` field to the HVAC button |
| `colorprompt.js` | `ColorPrompt` | Colour window: saturation / value map, hue slider, palette swatches with names (`DEVICE_COLORS` in `opts.js`, or the `palette` a caller passes), hex box; `openColorPrompt()` opens it for a device, `showColorPrompt()` for any other caller |
| `switch.js` | `ToggleSwitch` | Draggable on / off switch used in menus and windows |
| `stars.js` | `AnimatedBackground` | Star field behind the page: two square tiles of stars (509 and 383 px, so the pattern does not visibly repeat), each drawn once into a PNG and repeated as the `#star-field` background, drawn again only when the pixel ratio changes. Six shooting stars, each a small SVG line moved by a compositor animation, so nothing runs per frame. No canvas stays on the page, so the field cannot come back blank (a prerendered or background tab, a GPU reset). Paused when idle |
| `weather.js` | `WeatherWidget` | Weather in the top bar and its menu |
| `bookmarks.js` | `Bookmarks` | Bookmarks menu, add / edit window, file and lock |
| `lists.js` | `Lists`, `ListStore` | Lists window: lists and items, drag re-order, multi-select delete, completed toggles, per-list encryption, edit lock, connection status |
| `encrypt.js` | `FileCrypt` | Browser-side encryption of a file, used by `lists.js` (with its key, blob and password record helpers): PBKDF2 (310,000 rounds) splits into an AES-256-GCM key kept in the tab and a verifier hashed into a `V1\|SALT\|ITERATIONS\|CHECK` record file; the key is never stored or sent to the server |
| `upload.js` | `Uploader` | Photo and video upload in 1 MB chunks to `nodeapi/upload.js`, rebuilt under `/mnt/upload`; its progress a panel of the options window |
| `camera.js` | `CameraView` | Doorway live stream relayed by `nodeapi/camstream.js` (`/api/camera/<name>`), full screen |
| `wifi.js` | `SSIDpwd()` | Guest Wi-Fi password for the QR window |
| `winstack.js` | (functions) | The window stack: `installWindowStack()` layers every window and floating menu in the order shown and sets `window-active` on `<body>` while a window is open (see *Window stack*) |
| `viewport.js` | (functions) | The page's scale on a phone or tablet: `installViewportScale()` writes the viewport tag's width for the screen (see *Page scale*) |
| `error.js` | `HttpError` | The message popup and every failure report (see *Errors* below) |
| `opts.js` | (constants) | The site's options: `LED_PI`, `SITE_NAME`, `PAGE_NAME`, `HOME_PAGE_URL`, `EXT_PAGES`, and the lists `LED_EFFECTS`, `THEME_COLORS`, `DEVICE_COLORS` (see *Overview*) |

### utils.js

| Area | Exports |
| --- | --- |
| Timing | `REFRESH_INTERVAL` 10 s, `TIMEOUT_INTERVAL` 50 s, `sleep`, `requestThrottle` (with `cancel()`), `trackPromise`, `singleFlight`, `awaitQuiet` |
| Modules | `onDemandModule(importModule, what)`: a module loaded by its first use, with `.loaded()` and `.preload()` |
| API | `apiURL(route, params)` → an API address from the site's root (`/api/read?file=lists.save`), the one way to build one; `commandURL(action, arg, var)`; `sendCmd(action, arg, var, options)` → parsed JSON, or null with the failure reported (`{ quiet: true }` logs it to the console only); `loadMenu(url)`; `fetchAnswer(url)` → text, or throws `HttpError`; `readEventStream(url, signal, onEvent)` reads a JSON-lines stream (the LAN Scanner's, a Server window command's) event by event |
| Pico | `picoRequestQueue(target)` (one request at a time per Pico), `picoReplyError(reply, xmitPrefix, offlineText)` and its `PICO_REFUSED`, `PICO_NO_REPLY`, `PICO_CMD_ERROR`, `parsePicoNumber(reply, replyError)`, `readPicoLog(win, request, replyError, command, scrollToEnd)` |
| Files | `fileURL`, `readFile`, `writeFile` (retried after 250 and 750 ms on a dropped connection or 502–504), `savePOST`, `sendFileBeacon`, `reportFileFailure(what)` (reports why the last file request failed) |
| Text | `splitMenuData`, `fileRows`, `cleanString`, `boundedText`, `splitByDelimiter`, `isNumeric`, `menuRow`, `indicator` |
| DOM | `html` tag, `makeElement`, `svgElement`, `promptWindow` (with `SNAPPED_WINDOW_CLASS` or `SETTINGS_WINDOW_CLASS`, see *Window placement*, or `EVEN_WINDOW_CLASS`, see *Window titles*), `TRIMMED_TEXT_CLASS`, `swatchesTemplate` and `markSwatches` (a row of `.color-swatch` swatches, the one set larger), `onButtons`, `setSpinner` (by ids) and `showSpinner` (by elements a window holds), `classDisplay`, `setDisplayById`, `GoToExtPage` |
| Buttons | `registerListeners`, `dispatchRegisteredListener`, `gridButtonTemplate`, `dropdownButtonTemplate`, `closeButtonTemplate` (every window's Close or Cancel: an icon-only ✕ calling its `onClose`, through the delegated listener, the newest `onClose` kept when drawn again), `textBoxTemplate` (a prompt window's text box), `windowTitleTemplate` and `setWindowTitle` (a window's title, see *Window titles*) |
| Colour | `hexToRgb`, `rgbToHex`, `hsvToRgb`, `rgbToHsv`, `mapNumber` |
| Search and drag | `searchRowElement`, `searchTerm`, `searchMatches`, `DragSort` |
| Edit lock | `FileLock`: a lock file beside the data holding one row, `OWNER_TOKEN\|TIMESTAMP`, kept alive by a heartbeat; `onLost()` fires when another window takes it |

### Errors

`error.js` holds the message popup and every report of a failure, styled by `styles/error.css`. It imports only `opts.js` (for `SITE_NAME`), which imports nothing, so `utils.js` and every other module can use it.

| Export | What it does |
| --- | --- |
| `showPopup(message, options)` | The popup at the top of the page, 4 s; a plain notice ("[lists] password changed.") is markup, an error passes a node, a class and a duration |
| `reportError(what, error)` | Logs a caught failure and shows it as one of the two kinds below, whichever the error is |
| `reportNotConnected(what, reason)` · `reportException(what, reason)` | One kind directly, with a sentence of its own |
| `HttpError(status, body)` | Thrown for an error answer, so its status and text reach the popup |
| `logError(what, error)` | Console only, no popup |
| `installErrorHandlers()` | Reports uncaught errors and rejections; called once from `main.js` |

**Not connected** (wifi-slash icon) is a request that got no answer (Safari "Load failed", Chrome "Failed to fetch"), the device being offline, a 502–504 from lighttpd while the API is down, or LED hosts that did not answer. **Exception has occurred** (alert icon) is anything else: an error status, an answer that is not JSON, an error thrown in the page. Both show a sentence, then rows for what the page was doing (`what`, a gerund phrase: "sending lrxmit wl1_dual"), the error, the server's answer and where it was thrown, for 7 s, and log it all to the console under `[Automate]`. The newest error replaces the one on screen, so the popup always names the latest failure. The room status refresh shows no popup at all (`sendCmd(…, { quiet: true })`): its light turns red instead, and the failure is logged. `drawMenu()` given no data only logs, since the request that came back empty has already reported why.

Files are pipe-delimited text, one row per line. Lists rows are `LIST_ID|LIST_NAME|ITEM_ID|ITEM_NAME|CHECK_STATE` with row order as the order; stored names are printable ASCII without `|`, and an item's line breaks are stored as `~`.

## Styling

CSS is one sheet per component under `styles/` (`icons.min.css`, built at deploy by `fontawesome/build-icons.py`, first of all), and the order of the `<link>` tags in `index.html` matters: several component rules beat a `main.css` rule only by coming after it.

1. `main.css`: fonts (JosefinSans), the palette, buttons, text boxes (`.text-box`), prompts, popups, spinners. Must load first. `error.css` (the message popup and its error forms) comes straight after it.
2. `dropdowns.css`, then `livingrm.css`, `bedrm.css`, `bathrm.css`, then `server.css`: the dropdown menus and their rows, each room's own rules (subwoofer mode, bed window, bathroom settings), and the Server window (log size, options panels, the password and guest Wi-Fi prompts). Cut out of `main.css` and kept directly after it, in this order, so they meet every later sheet as they did before.
3. `groups.css`: the outlined Pixels, APT and room groups, and the landscape layout.
4. `stars.css`, `roomstate.css`, `roomswipe.css`, `weather.css`, `switch.css`, `upload.css`, `camera.css`, `colorprompt.css`, `pixels.css`, `thermo.css` (after `groups.css`, whose `.btn-group` it resizes), `lanscan.css` (which resizes `.btn-group` too), `wifisel.css`, `backup.css`, `bookmarks.css`.
5. `lists.css`: last, since it holds the drag-handle and search-row rules the bookmarks menu also uses.

**Colour.** Everything derives from one `--main-color` set by the theme picker; `:root` mixes it with white, black and transparency into the rest of the palette (`--main-trans-35` for button faces, `--main-black-30` to `-50` for the walls). When the colour's BT.601 brightness passes 135 (`MainMenu.LIGHT_LUMA`), the page takes `.theme-light` and button text turns black.

**Window placement.** Every prompt window (`.prompt_win` in `main.css`, and the windows that place themselves the same way: colour prompt, bathroom settings, Pixels, thermostat) is centred across the screen and placed down the space between the top bar (`--prompt-clear-top`) and the screen's bottom edge by its own height, never taller than that space (`--prompt-space-height`), scrolling inside when it does not fit. `--prompt-place` (0.5) is the share of the room a window leaves free that goes above it, so a short window stands in the middle of the space and one filling it starts just under the bar (0 puts every window just under the bar); `--prompt-top` and `--prompt-lift` (the window's `top` and its upward `translate`) are worked out from it on `:root`, both rounded down to whole pixels. A window placed by hand takes both: `top: var(--prompt-top)` and `transform: translate(-50%, var(--prompt-lift))`. A window holding sliders (the bathroom settings, Pixels and thermostat windows) also takes `.prompt_win--snapped` (`SNAPPED_WINDOW_CLASS` in `utils.js`), which centres it on whole pixels, as on a half pixel a slider's fill can leave a light line; the bathroom settings and Pixels windows are `.settings_win` (`SETTINGS_WINDOW_CLASS`), 302 px wide, their groups `.settings-box` with `.settings-box__head` lines and their button rows `.settings-actions`, all in `main.css`. A window that changes height while open (a panel or view swapped in) moves to stay centred.

**Window stack.** No window or floating menu has a z-index of its own in the sheets: `winstack.js` gives each one its z-index as it is shown, counting up from `--stack-base-z` (`:root` in `main.css`, 1000) in the order they were shown, so the newest is always on top and a window opened from another (the colour prompt from the bed or HVAC window, the bookmark edit window from the bookmarks menu, the HVAC window over the lists) covers it. Those still shown keep their order as others close, and the numbers are given again from the base each time, so they stay small. It finds them with one `MutationObserver` on the page, so no window tells it anything: a window is any `.prompt_win` (every `promptWindow()`), `.popup-win` (the camera) or `#color-popup`, and a menu any `.dd-content` outside a window (the top bar's menus, the weather menu, the grid's dropdowns); each counts as shown while it is drawn (`getClientRects()`), whether it is added and removed or shown and hidden by its style, class or `hidden`. A menu inside a window is layered by its window's own rules (`.dd-content`'s `z-index: 995` lifts it over the rest of the window). The message and volume popups (`.popup-alert`) are left out and stand above everything at `--popup-z` (10000). While a window (not a menu) is shown, `<body>` has `window-active`, and the main grid's buttons, outlines and labels fade to `--main-dim`, the theme colour darkened (55% with black): `groups.css` mixes the palette the buttons draw from again from it under `body.window-active .grid`, and their own 0.15 s transitions carry the change.

**Window titles.** Every window's title is a group label (`.btn-group-label`, `groups.css`) drawn by `windowTitleTemplate({ icon, text, titleId, titleClass, trailing })` (`utils.js`) and changed by `setWindowTitle(element, text, icon)`: 12 px bold capitals in the theme's tint, the icon of the button that opens the window and the text centred together on the window by `.win-title` (`groups.css`), as much space left of the icon as right of the text (bath for Bathroom, stars for Pixels, sync for Server Backup, palette for the colour prompt, ARCHIVE PASSWORD and the lists' password with a lock, star for the bookmark window, info for About, wifi for the guest Wi-Fi and a Pi's Wi-Fi selector). The capitals sit `--window-title-top` (10 px, `:root` in `main.css`) inside the window's border, the window's top padding, and `--window-title-gap` (8 px) over what is under them; a title too long for its window ends in an ellipsis. A window or panel that changes its title (the bathroom's read-outs and messages, the upload's progress, the lists' password forms, the text scroller's font and speed, its colour a dot after them) sets it with `setWindowTitle()`. The lists window's title alone is its own (`.list__title`, `lists.css`): mixed case at 25 px in the header buttons' tint, between them in the header, an icon their size (22 px) before it, the Lists button's list over the lists and a checklist (`fa-tasks`) with the open list's name inside one, set by `setWindowTitle()`. A small window of a few parts in a column (About, the guest Wi-Fi QR window) takes `.prompt_win--even` (`EVEN_WINDOW_CLASS` in `utils.js`, `main.css`): as tall as its content, every part centred, and `--window-even-gap` (10 px, the title's top) from the border to the title's capitals, between every two parts and from the buttons' walls to the bottom border, faces and walls together; a line of text in it takes `.text-trim` (`TRIMMED_TEXT_CLASS`), so the gaps measure to its capitals and baseline. The About window, 190 px wide, measures its logo's gaps to the house rather than the image's clear rows (`--about-logo-clear`), and sets it 5 px under the title (`--about-logo-top-gap`).

**Window buttons.** Every prompt window's own buttons (Close, Refresh, Send, Cancel …) take their height from `--window-button-height` on `:root` in `main.css` (70 px), and keep their own widths; the bookmark edit window's buttons alone keep their own height (50 px). In an even window (above) a row of buttons (`.popup-actions`) has them one gap apart, faces and walls together.

**Progress bar.** The upload panel, the volume popup and the backup wizard's gauge share one bar, `.progress_grid` holding `.bar_progress` (`main.css`), whose width is the percent: a Mac OS 9 barber pole in a pill, the fill banded top to bottom from `--bar-color` (the theme colour unless a window sets its own, as the wizard does for a result) under still diagonal stripes, in a sunken track with a black outline and a grey ring. It is hidden until a window shows it (`display: block`), and each window sets its own width and height (152 × 30 px as written, the volume popup's).

**Button spinners.** A button that waits on a read swaps its label for a turning `.btn-spinner` (`setSpinner()` / `showSpinner()`): give its template `textId` and `spinnerId` (`...spinnerIds(name)` from `dropdowns.js`). A plain spinner is 50 px across; with `iconSpinner: true` it is the icon's size instead (`.icon-spinner` in `main.css`: 1em of the button's font, or `--button-icon-size` where the button sets one) and in the icon's colour, as on the LAN Scanner's, Pixels' and thermostat's Refresh and the thermostat's Brightness circle. No icon turns with `fa-spin` while it waits; the blower's fan alone spins, to show it running.

**Groups.** A group sizes itself around its buttons, so button size is set only on `.button` (150 × 105 px). `groups.css` exposes its spacing as variables: 3 columns, 7 px clear, gap and spacing, a 12 px label with a 7 px gap above and below its capitals, a 20% fill.

The CSS rules to keep (`calc()`, `:hover`, translucency, the palette) are in `../CODESTYLE.md`.

## Testing the site

The repo holds no built icons, so a page served straight from `html/` shows every icon blank. An agent that tests the website (in the built-in browser with a mocked API) first builds them into its own folder under `/tmp`, its scratchpad when it has one, never into the repo:

```bash
python3 -m venv /tmp/fa && /tmp/fa/bin/pip install fonttools brotli
/tmp/fa/bin/python shared/fontawesome/build-icons.py --out <scratchpad>/icons
```

Then its test server answers `styles/icons.min.css` and `fonts/fa-*.woff2` from `<scratchpad>/icons/styles/` and `<scratchpad>/icons/fonts/`, and everything else from `html/`. Build again after a page names a new icon (`--check` with the same `--out` says whether it is needed). The builder refuses an `--out` inside `html/`, and the built files are git-ignored there.

## Deployment and conventions

`../login.sh` copies the site and API to the host, and `nodeapi/www-minify.sh` minifies the deployed site in place, then combines the stylesheets into `styles/site.css` in the order `index.html` links them and points the deployed page at that one file: yui-compressor for `styles/*.css`, `uglifyjs --compress --mangle` for the root `*.js` (local names only; top-level and exported names stay) (except `opts.js`, left as written for the LED installers' `sed`), with a cache under `/opt/www-mincache` so unchanged files are not recompressed; a change to the compressors' options (`JS_MIN_OPTIONS`, kept in the cache's `options.txt`) drops every stored output, so each file is compressed again. `installer.sh` on the host copies the staged site into `/var/www/html` (leaving `ram/` alone), installs the API and its service (`nodeapi/api-install.sh`, so `/opt/nodeapi` holds exactly the deployed files), and runs the minifier. The node API runs separately behind lighttpd and is not minified. lighttpd (`automate/config/lighttpd.conf`, `rpi/config/lighttpd.conf`) sends the page, `.js` and `.css` with `max-age=0`, so browsers revalidate them on every load: one stale cached ES module (iOS Safari keeps them otherwise) can fail to link against new ones and leave the page black.

Where new work goes (code style rules, including buttons, listeners and helpers, are in `../CODESTYLE.md`):

- A room's template, listeners, menus and windows live in its own module and sheet; code two rooms share goes in `utils.js` (the volume controls in `volctrl.js`), and anything that draws or opens a menu in `dropdowns.js`. A new room exports its config and is added to `ROOM_CONFIGS` in `main.js`. A feature that stands on its own is a class in its own module with its own sheet.
- Icons need no build step of their own: a page names any icon of the kit (`fad fa-bell`) and the next deploy builds it. The built sheet and fonts live only on `mgmt`, in the cache `/tmp/proos-fontcache`: before every deploy of the site (`automate` and every Pi), `../login.sh` checks the cache against the site with `build-icons.py --check`, builds into it when a page names an icon it lacks (or after a reboot cleared `/tmp`), and copies the cached sheet and fonts into the copy of the site it sends, logging each step under `Icons:`. A failed build sends the cache's older build (icons added since show blank), or, with no build at all, a site whose icons all show blank, with a warning. Never run the builder on the workstation into the repo, or commit its output; the kit stays out of `html/` so it is not deployed.
- A feature window that only opens on a press loads on demand: `onDemandModule()` in the module that opens it, and in `SERVER_PRELOADS` in `main.js` if the server page uses it. `upload.js` stays a normal import, as a file dialog must open inside the press.
- Imports go downwards only (`main.js` → rooms, `server.js` and `thermo.js` → `dropdowns.js` → `volctrl.js` → `utils.js` → `error.js` → `opts.js`; `viewport.js` and `winstack.js` import nothing and are used by `main.js` alone, and `opts.js` imports nothing and is read by `main.js`, `server.js`, `mainmenu.js`, `pixels.js`, `colorprompt.js`, `dropdowns.js` and `error.js`); a lower module that needs something from the page takes it as a parameter or through `configureMenus()`.
- Read and write state files through the site's file API, never a separate store.
- Report failures through `error.js` (`reportError` around a request, `reportFileFailure` after a failed `readFile` / `writeFile`), never a hand-written popup; `showPopup` is for notices.
- A new API command is a case in `executeMain()`, or an entry in a room's code table; a service with its own route registers it from its own module, as `upload.js`, `camstream.js` and `netscan.js` do. Query values must fit the API's character set, so free text goes as URL-safe base64.
- Pico firmware answers the `callPico` form: `http://<host>:4000/api?<cmd>,,<value>~`, with errors as text under HTTP 200.
