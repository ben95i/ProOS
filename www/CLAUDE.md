# Automate Home Automation Website

How the Automate website (`html/`) and its node API (`nodeapi/`) are built and work. The host side of the Server windows (the `apicmds.sh` scripts and the RAM disk files they write) is in `../README.md`.

## Where things are

| Path (this repo) | What | Deployed to |
| --- | --- | --- |
| `html/` | The UI: `index.html` and `main.js`, one ES module per feature in `core/` and `apps/` (see *Overview*), `styles/`, `img/`, `fonts/` | `/var/www/html` (staged via `/opt/rpi/config/html/` on a Pi) |
| `nodeapi/` | The node API (Express, CommonJS): `server.js` entry, `controller.js` command routes, one module per room (`livingrm.js`, `bedrm.js`, `bathrm.js`, sharing `rooms.js`) and per service, `opts.json` (see *API lists*) | `/opt/nodeapi`, run by `nodeapi.service` |
| `install.sh` | Run by the server's and every Pi's installer after the site is copied in (`bash www-install.sh <staged API> /opt/nodeapi /var/www/html`). Installs the staged API into `/opt/nodeapi`: copies new and changed files, deletes ones no longer deployed (keeping `node_modules`, dotfiles and `package-lock.json`), runs `npm install` only when `package.json` or `package-lock.json` changed; refuses a staged folder without `server.js`. Then minifies the deployed site in place and combines its stylesheets. Prints a table of each | Staged beside the installer as `www-install.sh`, not kept |
| `mockups/` | Design mock-ups of the site's windows, one self-contained HTML file each (`<feature>-mockups.html`, styles, fonts and icons inlined), drawn with the site's real templates and sheets before a window is built | Not deployed |
| `fontawesome/` | The Font Awesome Pro kit (`.woff2` only) and `build-icons.py`, which builds only the icons the site names into the folder given with `--out` (never inside `html/`). The output is git-ignored | Not deployed |
| `../automate/config/` | Host config: `installer.sh`, `lighttpd.conf`, `lighttpd.service`, `nodeapi.service` | The automate LXC |

There is no build step, test suite or linter; `html/` is served as written and minified only on the host, apart from the icons, which are built at deploy. On the host, saved state and every server command's output lives in `/var/www/html/ram/store/`, in the RAM disk shared with `pve`, whose top level holds only command triggers (its folders are listed in `../README.md`, *Website → host commands*).

## Overview

Automate is a one-page site in plain JavaScript ES modules, no framework. `index.html` loads `main.js`, which draws the whole page from template literals and imports one module per feature and one per room.

**Module folders.** `index.html` and `main.js` are in the site's root, and every other module is in one of two folders. A module is named in this reference by its file name alone, as no two share one; only `rooms.js` is also an API module's name, so the page's is written `core/rooms.js` and the API's `nodeapi/rooms.js` wherever the two could be confused.

| Folder | Holds | Modules |
| --- | --- | --- |
| `core/` | The components the others share | `utils.js`, `api.js`, `files.js`, `buttons.js`, `widgets.js`, `error.js`, `opts.js`, `windows.js`, `dropdowns.js`, `devicemenus.js`, `leds.js`, `volctrl.js`, `switch.js`, `loadgauge.js`, `groups.js`, `colorprompt.js`, `encrypt.js`, `mainmenu.js`, `topnav.js`, `stars.js`, `status.js`, and `rooms.js`, what draws and reads a room |
| `apps/` | The windows and widgets, one feature each, and the rooms, one module each | `about.js`, `apt.js`, `backup.js`, `bookmarks.js`, `camera.js`, `disks.js`, `lanscan.js`, `lists.js`, `pixels.js`, `pvestatus.js`, `server.js`, `txtscroll.js`, `upload.js`, `ups.js`, `vms.js`, `weather.js`, `wifisel.js`, `wifistatus.js`; the rooms `livingrm.js`, `bedrm.js`, `bathrm.js`, and `hvac.js` (the thermostat window) |

A module imports one in its own folder as `./<name>.js` and one in the other as `../<folder>/<name>.js`. An address a module gives the page (`img/…`, `/api/…`) is still read from the page, so it does not change with the module's folder. The stylesheets stay together in `styles/`.

**Import layering.** Imports go downwards only, so nothing calls back up:

`main.js` → `topnav.js`, `apt.js` → rooms (`livingrm.js`, `bedrm.js`, `bathrm.js`), `server.js`, `hvac.js`, `txtscroll.js` → `pixels.js` → `windows.js` → `devicemenus.js` → `dropdowns.js` → `volctrl.js` → `buttons.js` → `status.js` → `api.js` → `utils.js` → `error.js` → `opts.js`

`files.js` builds on `api.js`, and `widgets.js` on `utils.js` alone.

`windows.js` holds the window stack, started by `main.js` alone, and the window kit the VMs, UPS, Disks and Status windows are opened through; `loadgauge.js` imports nothing and is used by the window kit for those windows and by `server.js` for the Archive; `groups.js` imports nothing either, and is used by the module of each group that can be hidden, by `topnav.js` and by `main.js`. What a lower module needs from the page is handed to it: the function that closes the page's other menus (the bookmarks' and the weather's) to `dropdowns.js` once, by `setPageMenuCloser()` in `topnav.js`, and the page's handler for a status pick to `status.js` by `setStatusPickHandler()`, the page's rooms to `apt.js` by `setAptRooms()` and to `topnav.js` by `setTopNavPage()`, and what the Pixels buttons take from the page to `pixels.js` by `setPixelsPage()`. Anything else a lower module needs from the page it takes as a parameter, as the Pixels' menus take what their rows open.

**Device models.** One codebase serves three models, picked at load from `PAGE_NAME` and `LED_PI` in `opts.js`; only that model's markup is drawn.

| Model | Detected by | Draws |
| --- | --- | --- |
| Server | `PAGE_NAME` equals `SITE_NAME` (`Automate`) | Everything: top bar, APT, Pixels (with every LED host's status on its buttons), room groups, Server windows |
| LED Pi | any other `PAGE_NAME`, `LED_PI` true (set by `ledwall`, `ledgrid`, `ktchpi` installers) | Pixels group (with the Pi's own pixels' status on its buttons), LED text scroller, Pi main menu, network icon |
| Pi | any other `PAGE_NAME`, `LED_PI` false | Pi main menu, network icon |

**`opts.js`** (`core/opts.js`) holds the site's options, imports nothing, and is never minified, so installers can rewrite a line with `sed`: `LED_PI`, `SITE_NAME`, `PAGE_NAME` (the Pi installer sets it to the module's `brand.txt` name, or `RaspberryPi`), `HOME_PAGE_URL`, `EXT_PAGES`, the timings and theme defaults a person may tune (the table below, each with its value and what it does written beside it in the file), and the fixed lists `LED_EFFECTS` (`[command, name]`), `RELAX_SOUNDS` (`[sound, name]`, the bedroom's Relax menu), `THEME_COLORS` and `DEVICE_COLORS`. Every deploy brings it back as written before the installers edit it. `index.html` has no `<title>`; `main.js` sets it from `PAGE_NAME`.

| Option | Sets |
| --- | --- |
| `REFRESH_INTERVAL` | How often a status kept on buttons (the room's, the Pixels') is read |
| `TIMEOUT_INTERVAL` | The time without a click before the status refresh and the open windows' polling pause |
| `STATUS_QUICK_REFRESH_DELAYS` | The quick status reads after a pick, one delay per read |
| `STATUS_READ_ATTEMPTS` | The unanswered status reads in a row before the failure is shown |
| `STATUS_RETRY_DELAY` | The wait before an unanswered status is read again |
| `SLIDER_MS` | How often a dragged slider sends its level |
| `POPUP_MESSAGE_MS` · `POPUP_ERROR_MS` | How long the message popup shows a notice, and a failure |
| `VOLUME_POPUP_MS` | How long the volume popup shows |
| `ROOM_REST_MS` | How long the room selector rests on a room before its status is read |
| `COLOR_PICKED_MESSAGE_MS` | How long the colour picker's title names a colour just picked |
| `THEME_DEFAULT_COLOR` | The theme colour until one is picked |
| `THEME_LIGHT_LUMA` | The brightness above which the text on the theme colour turns black |

## Architecture

The browser never talks to a device. lighttpd serves the static files and proxies `/api` to the node API, which listens on the loopback alone, where each device has a route of its own below its room's (`/api/livingrm/lamp/<command>`), registered by the room's module.

`browser → lighttpd → /api/<room>/<device>/<command> → node API → room module → Pi / Pico`

Pis answer their own Automate API routes through their own lighttpd (`callPiRoute()`), Pico controllers answer `http://<host>:<port>/api?<cmd>,,<value>~` (`callPico()`), and every device call is given up on after a time limit (`PROCESS_TIMEOUT` in `nodeapi/rooms.js`), so a device that is off never holds a request. Server windows that need the Proxmox host drop a trigger file in the RAM disk and read the file the host writes back (see `../README.md`, *Website → host commands*).

## How the page is built

1. **Load.** On `DOMContentLoaded`, `holdTransitions()` disables transitions until the first frame, `installViewportScale()` sets the page scale, `loadPage()` injects `buildPageHTML()`, `loadMainMenu()` applies the saved theme colour, and `installWindowStack()` starts layering windows. The theme must come before the window stack, the first code to read computed styles.
2. **Features.** `loadFeatures()` starts the server-only parts (last room from `localStorage` `ctls-mode`, `RoomStateManager`, and on idle the preload of `SERVER_PRELOADS`), the top bar's widgets (`startTopNav()` in `topnav.js`: `RoomSwipe` and `WeatherWidget` on the server page, `WiFiNavIcon` on a Pi's), on a page that draws the Pixels group (the server's and a LED Pi's) `PixelsStateManager`, then the stars and the activity timer.
3. **Buttons.** Each template is followed by `registerListeners({ id: handler })`. One delegated click listener on `document` (`dispatchRegisteredListener()` in `buttons.js`) walks up from the target to the first registered id, so markup drawn later needs no binding.
4. **Every click.** `handleClicks()` reports a pick that changes a device (`reportStatusPick()`, see *Device status icons*), restarts the activity timer (`TIMEOUT_INTERVAL`) and closes open menus unless the click was on a `.button`, a bookmark or a `.nohide` element. When the timer runs out, `activityStop()` pauses the room's and the Pixels' status refresh (the buttons' status icons turn mostly transparent) and the open thermostat and VMs windows' polling (the stars run on, their animations the compositor's alone); the next click calls `activityBegin()`, and each paused window reads at once.
5. **Teardown.** `removeDropdowns()` closes menus and destroys their toggle switches. `App.destroyAll()` runs on `pagehide` (iOS never fires `beforeunload`), and a page restored from the back/forward cache reloads.

Shared state lives on `window.App`: service instances, drawn menu rows, open toggle switches and the current room.

**On-demand modules.** A window that only opens on a press is loaded with `onDemandModule()` in the module that opens it, and listed in `SERVER_PRELOADS` in `main.js` if the server page uses it (the APT group's `loadHvac`, `loadLists` and `loadCamera` are `apt.js`'s, the Picker's `loadColorPrompt` `pixels.js`'s, the top bar's `loadBookmarks` and `loadWiFiSelector` `topnav.js`'s, the Server windows' `server.js`'s). `upload.js` stays a normal import, as a file dialog must open inside the press, and the Pixels window is part of `pixels.js`, which the page imports for the Pixels' menus and status icons. What closes or pauses such a window from outside calls it with `.ifLoaded('<function>')` (`loadHvac.ifLoaded('closeHvacWindow')`), which does nothing while the module is not in, as a window never loaded is not open: the page's teardown, the activity timer's pause and resume of the thermostat and VMs windows, and the Server options closing the LAN Scanner. The Server windows are opened by one function, `openWindowFromOptions(loadModule, openerName)` in `server.js`.

### Dynamic menus

The menu code all menus share is in three modules of `core/` (`styles/dropdowns.css`): `dropdowns.js` opens and closes the menus, draws their rows and builds each row by its kind, `devicemenus.js` holds the menus that ask a device for its state (`openDeviceMenu()`, and the power and input menus built on it), and `leds.js` the rows every LED menu shares, with the LED state they are drawn from. A menu of one feature is in that feature's module, with what it reads and sends: a room's menus in the room's module (the bedroom's Ambient and Relax in `bedrm.js`, the living room's More... in `livingrm.js`), the Pixels' Controls and Effects in `apps/pixels.js`, the room selector's in `topnav.js`. A menu's rows are an array of row objects, one per row in menu order, written by the code that opens the menu. `drawMenu(rows, menuId)` builds them through `createListItem()` and its `ROW_BUILDERS` table (both in `dropdowns.js`). Each request stamps a token (`beginMenuRequest()`), so a reply that lands after another menu opened is dropped.

`openDeviceMenu(config)` is the common device-button path: open the dropdown, show the spinner, send one command, and draw the rows its `build(reply)` answers (an empty array leaves the menu empty). No menu's rows come from the API: a device menu asks only for its device's state and writes the rows itself, the Pixels' Effects menu lists `LED_EFFECTS` (`opts.js`) and marks them from the LED hosts' state (`showLedEffectMenu()` in `pixels.js`), and the Relax menu lists `RELAX_SOUNDS` (`opts.js`) with no request, and marks them from the player's reading on the Relax button's status icon (`showRelaxMenu()` in `bedrm.js`). The LED menus (the bedroom's Ambient, the Pixels' Controls and Effects) share their rows: `ledPowerRows(state, picks)` writes the Off and Pause rows, Off only while the LEDs are on and Pause only while an effect runs, each doing what the menu's `picks.off` / `picks.pause` function does, and `ledEffectIndicator()` picks an effect row's indicator, both from an LED state (all in `leds.js`). `showPowerMenu(powerMenu)` draws on/off and slider menus from a power menu object, `{ route, cmd, slider, part }`, which a room's `power` grid row is: the switch sends `<cmd>on` / `<cmd>off`, and `slider`, when the row names one, puts a slider under it that sends its level as `<cmd>_set`, `'always'` for one that is always there (the floor lamp's) and `'while-on'` for one there only while the device answers a level (the bedroom PC's display, while it is on); `part`, `{ label, icon, cmd }`, when the row names one, puts a row under the slider, the menu's last, for a part of the device that is turned on and off apart from it (the bedroom PC's display): the part's label, then its icon in an indicator's place, green while the part is on, a pick sending `<part cmd>off`, and in its own colours while it is off, a pick sending `<part cmd>on`, left out while the device does not answer the part's state. The device answers `state~level~part state`, the last two for a menu that names a slider or a part. A row with no `slider` and no `part` has only its switch, and for a PC that is waking or going to sleep one row, Waking... or Sleeping..., in place of its rows (`POWER_CHANGE_ROWS`), `showInputMenu(config)` an amp's inputs.

A row object names its `kind`, and its other properties say what the row shows and what a pick of it does. A command a row sends is written out in full, as `send: { route, command, value }`, the route the device's (`livingrm/stereo`):

```js
{ kind: 'item', label: 'USB', icon: 'fad fa-computer-speaker', indicator: 'grnind',
  send: { route: 'livingrm/stereo', command: 'usb' } }
{ kind: 'slider', level: 128, send: { route: 'livingrm/lamp', command: 'wl1_dual_set' } }
{ kind: 'toggle', on: true, send: { route: 'livingrm/lamp', command: 'wl1_dual' } }
```

| Kind | Draws | Its properties |
| --- | --- | --- |
| `item` | A label; a pick sends its command or calls its function, and a row with neither only shows its label (Error, Offline, Muted) | `indicator`: an indicator after the label, `grnind`, `blkind` (`indicator()` in `utils.js` answers these two for on / off), `ylwind`, `redind`, `playind` (`PLAYING_INDICATOR`), a green play in the dot's place: what the row names is running, or `startind` (`STARTING_INDICATOR`), the same play pulsing: what the row names is on its way to running. `send`: `{ route, command, value }`, the value optional. `onPick`: a function, for a row that does something else (a room, an LED effect, a relax sound, Subs Gain, More...) |
| `slider` | A level slider with an icon on its thumb, the bulbs unless it names others (struck through at the bottom, dim on the lower half, bright on the upper) | `level`. `send`: `{ route, command }`, each level sent as the command's `?value=<n>` while sliding, throttled (`SLIDER_MS`), one level on its way at a time (`newestLevelSender()`), so the release value always lands last. `onLevel`: a function handed each level at the same pace, for a browser-side setting that sends nothing (the main menu's stars slider). `icons`: the thumb's icons (`SLIDER_ICONS`) |
| `toggle` | A `ToggleSwitch` | `on`. `send`: `{ route, command }`, a flip sending `<command>on` / `<command>off`; turned off, it takes the menu's `whileOn` rows out |

Any row also takes `label`, `icon` (an icon's classes, drawn before the label), `endIcon` (drawn after it), `id` (the element's id in place of `menu-<n>`, for a row its module registered a listener for), `rowClass`, `keepMenuOpen` (a press leaves the menu open), `whileOn` (true for a row there only while its menu's switch is on, a slider or an item) and `noStatusRefresh` (the row turns nothing on or off, see *Device status icons*, *Which picks*).

**Device menu config.** `openDeviceMenu(config)` takes `menu` (the dropdown's id), `target` (the device's route, `livingrm/lamp`), `cmd` (the command that reads the device's state), `build` and, optionally, `spinner` (the name given to `spinnerIds()` for the button's label and spinner, the menu's id when left out). `build(reply)` is handed a text answer with its line endings stripped, and any other answer as it came: an object, or null for a request that failed, which `sendCmd()` has already reported. It answers the menu's rows as row objects. `showInputMenu(config)` takes the same `menu`, `target`, `cmd` and `spinner`, plus `offCode` (what the amp answers while it is off, which draws the Offline row) and `inputs`, the choices `inputMenuRows()` takes: `[{ code, cmd, label, value, icon }]`, `code` being what the device answers while that choice is live, `value` and `icon` optional. An answer that is not a number draws the Error row.

## Page features

### Page scale

On phones and tablets `installViewportScale()` in `main.js` rewrites the viewport tag before the page is drawn and on every resize, which a rotation causes. A phone (short side under `MOBILE_PAGE_WIDTH`) gets that width as its page width upright, so every phone shows the same layout, and sideways a width that keeps the same scale. A tablet gets `width=device-width, initial-scale=1`. The width comes from `screen.width` / `screen.height` (and `screen.orientation`, as iOS always reports them upright; a browser without it is laid out as upright), never from the page's size; a screen that reports no size leaves the tag alone. Desktop browsers ignore the tag.

### Top bar

`topnav.js` holds the bar: its template (`topNavTemplate()`) and its menus' containers (`navDropdownsTemplate()`), both drawn into the page by `main.js`, its buttons' listeners, the room selector's menu and what a pick, a turn and a rest of it do, the opener of the bookmarks menu and of a Pi's Wi-Fi selector, and the close of the bar's own menus. The widgets are their own modules, which it starts (`startTopNav({ isServer })`): `mainmenu.js`, `bookmarks.js`, `weather.js`, `wifistatus.js`, and the selector's cube and swipe in `core/rooms.js`. `main.js` hands it the page's rooms once, before the page is drawn: `setTopNavPage({ roomConfigs, selectRoom, countActivity })`, the rooms by key, what draws a room, and what restarts the activity timer.

- **Hidden groups' icons** (`groups.js`, see *Hiding groups*): one per group hidden from the main grid, left of the weather.
- **Room selector** (`core/rooms.js`, its menu and picks in `topnav.js`): a tap opens a menu of the other rooms, and a swipe turns to the next or previous room in `ROOM_CONFIGS` order. The room status is read only once the selector rests on a room for a moment (`ROOM_REST_MS`), so a run of swipes reads only the last room.
- **Weather** (`weather.js`, `WeatherWidget`): reads `/api/weather` again every few minutes, the API keeping each reading about as long.
- **Network icon** (Pi models only, see *Network icon and Wi-Fi selector*).

Every top bar icon takes the `.nav-icon` class, which sets its size and spacing from `--nav-icon-size` / `--nav-icon-gap` on `.topnav`; a new icon needs nothing else.

### About window

`about.js` (loaded through `loadAbout` in `mainmenu.js`), on every model: `PAGE_NAME`, the release and author, and this device's OS, kernel, CPU (`cpuShortName()`), load, memory and uptime from `GET /api/sysinfo`. It reads on opening and on Refresh; a press during a read joins it, and a read that lands after the window closed is dropped. On the server these are the automate container's details, on a Pi the Pi's own.

### Hiding groups

On the server page any group of the main grid (APT, Pixels, the room's) can be hidden: it goes off the page, the groups under it moving up, and its title's icon shows in the top bar, just left of the weather. A press on that icon puts the group back and takes the icon away. Nothing is animated. `core/groups.js` holds all of it (`styles/groups.css`):

- **The label.** A group's module draws its label with `groupLabelTemplate({ groupId, hideable, icon, label, iconId, textId })`, `groupId` being the id of the group's own `<fieldset>`, and registers `groupHideListeners(groupId)` with its listeners. The label then has two parts a press hides the group with, its title (the icon and the text) at the left and a hide icon at the right end, each with the label's padding round it; a press between them does nothing. The title's icon and text and the hide icon are one size, the hide icon faint and with a wider press area to its left, so a finger hits it. Without `hideable` the label is a plain one, the title alone, and the group cannot be hidden, as on a LED Pi's page. Either label's size, height and opacity (its title's, and the hide icon's own) are the `--group-title-…` variables in `groups.css`, which touch no window's title (see *Styling*, *Window titles*).
- **Top bar icons.** `hiddenGroupIconsTemplate()` is their container, drawn into the bar by `topnav.js`. `drawHiddenGroups()` draws them, and writes the bar only when they differ from what it shows: one icon per hidden group, its classes read from the group's own title icon (so the room group's is the room's), in the order of the groups in the grid, from the left.
- **Two kinds of group.** A group is hidden either by the user or by the rooms, never both: one named in `GROUP_HIDDEN_ROOMS` (`main.js`) is the rooms' to hide and show, and every other is the user's. `groups.js` holds the groups hidden now as one set, whichever kind they are, so `drawHiddenGroups()` draws both the same way and either leaves its icon in the top bar.
- **The user's.** `setGroupHidden(groupId, hidden)` is a press of a title, a hide icon or a top bar icon. A hide is kept, one state for every room, in the browser (`localStorage` `hidden-groups`, the hidden groups' ids, as the theme colour is kept): `groups.js` reads it once as the page loads and writes it back at each press. Such a group stays hidden in every room until its top bar icon is pressed.
- **The rooms'.** `GROUP_HIDDEN_ROOMS` lists each such group with the rooms it is hidden in. `selectRoom()` hands the room's key and the table to `setGroupsForRoom(roomKey, groupHiddenRooms)` as a room is drawn, which hides the group in a room its row names and shows it in every other, whatever it was before. Its state is never kept: a press of its title, hide icon or top bar icon changes it only until a room is drawn again, and a page just loaded goes by its room alone.

The Pixels group is the one the rooms hide: the bedroom and the bathroom hide it, and the living room, where the pixels are, shows it.

### Pixels

`pixels.js` holds the whole group: its template (`pixelsGroupTemplate({ hideable })`, drawn into the main grid by `main.js`, on the server page as a group that can be hidden, see *Hiding groups*), its three buttons' listeners, their menus and status icons, and the Pixels window. What the buttons take from the page `main.js` hands in once, as the page starts: `setPixelsPage({ openTextScroll, offerPixelsWindow, onColorSent })`, the text scroller's opener (`txtscroll.js` builds on `pixels.js`, so `pixels.js` cannot import it), whether the page has the Pixels window (the server's alone), and what has the Pixels' status read again as the Picker sends a colour.

- **Picker** (`openPixelColors()`): the colour prompt, sending `leds hex …`.
- **Controls** (`showPixelsControlMenu()` in `pixels.js`): drawn as it opens from one request, the LED hosts' status (`/api/leds/hosts/status`, below), as the bedroom's Ambient menu is drawn from its lights' state: Off only while any host's pixels are on, Pause only while any host runs an effect (`ledPowerRows()`, the rows the Ambient menu shares), a brightness slider (`/api/leds/brightness?value=<n>`) and under it a speed slider (`/api/leds/speed?value=<n>`), starting at the first answered host's brightness and speed, and on the server More..., which opens the Pixels window (`openPixelsWindow()`, in `pixels.js` too; the page says whether it has the window, `showPixelsControlMenu({ offerPixelsWindow })`). A host that gave no state counts as lit and running, as it may be, so Off and Pause are both offered; with no host's state known (none answered, or the request failed) an Error row stands over Off, Pause and More..., with no sliders. Both sliders span the menu, which is its button's width as the Floor lamp's is, and each thumb carries its icon, centred on it: a bulb, struck through at the bottom, dim on the lower half and bright on the upper, and a turtle on the lower half, a rabbit on the upper (`PIXELS_SLIDERS` in `pixels.js`, `addThumbIcon()` in `widgets.js`). The speed runs from the slowest at the left end up to real speed at the right end (`PIXELS_SPEED_REAL`), where it starts; nothing runs faster than real speed (`rpi/effects/effectspeed.h`, see `../README.md`, *Effect speed*). A Pi deployed before the speed answers no speed, and its slider is left off. The Pixels window lists every LED host from `/api/leds/hosts` and asks each for `/api/leds/hosts/<name>/status` at once, so one host being down holds up nothing. Each host gets its own Brightness and Speed sliders, told apart by the same thumb icons with no label text (`makeIconSlider()`) (`/api/leds/hosts/<name>/brightness?value=<n>`, `…/speed?value=<n>`, throttled); a host that gives no speed shows its Speed greyed at real speed. Refresh re-reads the list and statuses and updates the boxes in place while the host list is unchanged.
- **Effects** (`showLedEffectMenu()`): the effects in `LED_EFFECTS`, drawn as the menu opens from the same one request, each with an indicator as the Ambient menu's effects have (`ledEffectIndicator()`): a green play on the effect that is running, a green dot on one paused, a black dot on every other. The indicators are there only while the hosts are in sync (`ledStateInSync()` in `leds.js`): all running the same effect, all paused on the same effect, or none showing an effect (off, or a colour), where every dot is black. While the hosts differ, or any host's state is not known, no row has an indicator, so nothing is marked that only some of the pixels do. Shuffle never has one. TextScroll opens the LED text scroller (`txtscroll.js`: `textScrollTemplate()` drawn into the page by `main.js`, `openTextScroll()` handed to the Effects menu as it opens, `showLedEffectMenu({ openTextScroll })`), which sends its message with its colour, font and speed as the `textscroll` effect. The server picks Shuffle from `ledShuffle`, so every host plays the same effect.

Effects, Off, Pause and the scroller go through `sendLeds()` in `pixels.js`, which names any LED host that did not answer.

**Status icons.** The three buttons show what the pixels of every LED host show, as the room's buttons show their devices (see *Device status icons*); on a LED Pi's page, the Pi's own pixels.

| Button | Icon |
| --- | --- |
| Controls | A black dot while every host is off, nothing while any host is on, as the Effects' and the Picker's icons say what it shows (the device's `change` then `blank`), and a red dot when any host's status cannot be read |
| Effects | A green play while any host runs an effect, a green dot while none does and any shows a paused effect (the device's `change` then `paused`), and nothing otherwise |
| Picker | A green dot while any host shows a colour, and nothing otherwise |

A host that shows something is lit whatever its brightness: at the bottom of the slider pixelserver still gives its least light (see `../README.md`, *Pi-side node API*), so the icons go by what each host shows alone, and the brightness slider changes none of them.

`PixelsStateManager` (`pixels.js`) reads them with one request, `/api/leds/hosts/status`, which answers a row per host, `{ hosts: [{ name, value, speed, unanswered }] }`: `value` is the host's LED state, `lit~level~shown~running` (`1~128~maze~1`, the form the bedroom's ambient lights answer in, read by `leds.js`), or, for a host that gave no status, why (`No answer from Kitchen`), and `speed` an answered host's speed, for the Controls menu's slider. The Controls and Effects menus read the same route as they open (`ledHostRows()` and `ledHostReadings()` in `leds.js` read its answer for all three). The page turns the rows into three devices of its own (`pixels-lit`, `pixels-effects`, `pixels-color`, in `PIXELS_STATUS_IDS`), which the shared status refresher paints. The Effects and Picker icons go by the hosts that answered; only Controls shows a host that failed, named in the report, after the same run of unanswered reads as a room's device. When the request itself fails, Controls turns red and the other two show nothing. The request is the Pixels' own, sent beside the room's status and never waiting for it, with the room status's timing: at the refresh interval, soon after a pick, and paused with the activity timer. A pick in the Pixels group (an effect, Off, Pause), the scroller's Send and Clear and a colour sent from the Picker have it read again soon; TextScroll, More..., the brightness and speed sliders and the Pixels window's sliders do not, as no level changes an icon. A scene has both statuses read again, as a room's lights-off also stops the pixels.

### APT

`apt.js` holds the whole group: its template (`aptGroupTemplate()`, drawn into the main grid by `main.js`), its buttons' listeners, the scenes it sends, the HVAC button's icons, the camera window's markup (`cameraPopupTemplate()`) and what opens the thermostat, camera, Server and lists windows. It knows the rooms only as `main.js` hands them in once, before the page is drawn: `setAptRooms({ configs, currentRoute })`, every room's config in room menu order and a function answering the route of the room on screen.

| Button | Sends / opens |
| --- | --- |
| All Lights on / off | `/api/<room>/scenes/lights-on`, `lights-off` for the room on screen |
| Room on / off | `/api/<room>/scenes/on`, `off` for the room on screen |
| All Rooms on / off | `/api/scenes/all-on`, `all-off` |
| YouTube · Media | Links from `EXT_PAGES` |
| HVAC | Temperature and thermostat window |
| Doorway | Live camera, full screen (`camera.js`) |
| Server | Server options window |
| Lists | Lists window (`lists.js`) |

### Server options and Archive

`server.js` (`styles/server.css`) holds the options window, its panels (main, LAN Scanner, upload) and the Archive's password and progress dialogs. These windows exist only on the server page. `apt.js` opens and closes them through `openServerOptions()` and `closeServerWindows()`, and the camera puts them away (`closePopup()`, in `apt.js` too). Panels are drawn and bound by `openServerPanel(template, afterDraw)`, and each panel's title comes from `PANEL_TITLES`.

The main panel holds: Scanner, Archive Attach / Detach, Upload, and buttons that open the Backup wizard, VMs, Disks, UPS (Battery) and Status windows.

**Archive.** Attach and Detach (`mnt_arch_region`, `unmnt_arch_region`) are followed in a dialog over the options window (the lists window's dialog style), through `GET /api/svrcmd`:

- Attach first asks for the Archive password (titled Archive, the box saying Enter password). Unlock replaces the password dialog with the loading gauge (`LoadGauge`, see *Styling*), writes the password to `ram/store/fusearch.txt`, then runs `mnt_arch_region`. Detach shows the gauge at once.
- The gauge draws each step the host prints (`@STEP|<state>|<n>|<count>|<detail>`, its bar filling a step at a time, the last share kept for the result) and stays on the result (`@RESULT|<state>|<detail>`: Attached, Detached, Not Attached, In Use, Unlock Failed (a wrong password, shown with no line), Failed) at a full bar; the line formats are in `../README.md`, *Website → host commands*. States are in `ARCHIVE_STATES`. A host run that ends with no result, a stream cut short or an error answer is shown as Failed or No Answer and reported through `error.js`.
- While waiting on the other Archive command (another user's run holds `store/regions.txt`), the gauge says so.
- One runs at a time from the page. Close (or closing the options window) leaves it running on the host and followed; Attach or Detach pressed meanwhile shows its progress again. Closing a finished one forgets it, and closing the options window clears the password box.

**Upload** (`upload.js`, `Uploader`) opens the file dialog, then shows its progress as a panel. Close and Back leave the upload running and Upload shows the panel again; Cancel stops it, and the file it stopped goes back to waiting. A successful run gives no popup, and neither does a cancelled one, but a file that failed is reported.

### LAN Scanner

`lanscan.js` (`lanScannerTemplate()`, `openLanScanner()`, `closeLanScanner()`, `styles/lanscan.css`), a panel of the options window drawn as the Disks window, at its text sizes: flat filter chips (All, Online, Offline, Tracked, each a count over its name) over the list, each row a Disks row (indicator, device icon, the name over the maker, the address over the MAC on the right; a host that answered SSH has SSH in white in a blue dot), and the Disks window's Close / Back / Refresh row. It streams `GET /api/netscan` and draws each host as its line arrives, redrawing it in place when it is sent again. Device icons come from the maker's name (`LANSCAN_VENDOR_ICONS`). The window is at least the Disks window's width and grows to fit the widest row (up to nearly the screen's width, where a name or maker wraps), measured over all rows so that filtering never resizes it; on a short screen the list shrinks so the buttons always show. Refresh starts a new scan, or joins one already running on the server. Leaving the panel stops the reading. Failures are reported and keep the rows already drawn.

### Backup wizard

`backup.js` (`openBackupWizard({ onBack })`, `styles/backup.css`) runs every backup as a host job (`tank-backup.sh`, see `../README.md`, *Backup jobs*) through `/api/backup/…`.

- **Gauge**: the running job's phase and percent, the last job's result, or the drives' state (`loading`, `offline`, `running`, `finished`, `ready`, `locked`, `nodrives`).
- **Stages**: Backup type (external drives or VMs/LXCs) → Attach drive(s) (a check button that asks the host to scan, `POST /api/backup/status`) → Unlock drives (passphrase; every pool shares one, so a wrong one leaves all locked; each unlocked pool shows its free space, yellow once little is left (`LOW_SPACE_FRACTION`); its icon and name, glowing under the pointer, open its details) → Back-up (Standard or Checksum, an Eject when finished switch, per-share or per-guest progress, Cancel) → Eject drives. Picking VMs/LXCs hides Attach and Unlock, and hides Eject too unless drives are unlocked.
- **One run at a time**: the window shows one run through the stages. Once the backup or an eject begins, Attach drops its connected count and Unlock its drives' free space and its passphrase box (the backup changes the space, an eject locks the drives), and a finished eject stays on the line as done. A job's result (the gauge's word, each stage's outcome) stays for a while after the job ended (`RESULT_KEEP_MS`, counted from `@DONE`'s end time), until the check button is pressed, until the other backup type is picked, or until a check finds every drive of an external drive job unplugged; then `clearResult()` starts the window over, its bar empty (Type alone counts nothing). A drive a status written before the result expired found connected (not imported) counts as absent until a check looks again, as it may have been unplugged since.
- **Log**: the info button in the gauge's corner swaps the line and the gauge for the log, which fills the window at the size it had, titled Backup Log; Back returns to the line and the gauge. It holds the job's events as sentences, plus the drive scans the wizard asked for (the host logs nothing for those), and each file a share's rsync changed (as many per share as the host lists).

`BackupFlow` reads `/api/backup/status` and `/api/backup/log` on opening, after each action and on Refresh (which reads what the host last wrote and asks it for nothing). It polls only while the host is busy (every `BUSY_POLL_MS`), each draw writing to a stage's row only where its state, number or line changed:

- a job runs or holds the lock;
- a job has ended but the host has not yet rewritten the status (its `STATE` still names the job; given up on after a short wait);
- a requested job has not begun (an exception once it has waited too long);
- a scan is awaited.

Idle, it reads nothing. Until the new status lands, `@POOL` outcomes stand in for the pools' state.

**The flow's stage.** `BackupFlow` is the window's view of the backup: `new BackupFlow(onChange)`, then `open()`; it calls `onChange(flow)` after every read and action, and `close()` stops it. Its `stage` says where the backup stands, and the gauge and every stage's row are drawn from it:

| `stage` | Means |
| --- | --- |
| `loading` | Nothing read yet, or the host has not scanned the drives yet |
| `offline` | The API did not answer |
| `running` | A job runs, or one asked for has not begun yet (`pending`) |
| `finished` | A job this window watched has ended, until it is acknowledged or its result expires (`resultExpired`) |
| `ready` | No job runs and a drive is attached |
| `locked` | No drive is attached, and one is connected (or imported but not mounted) |
| `nodrives` | No backup drive is connected |

**Whole-process bar.** The bar under the gauge shows how far the whole process has got, not one job (`processPercent()`). Each stage of the backup type picked that is not skipped has a weight (`STAGE_WEIGHTS`), and its share of the bar is its weight over the weights of the stages in the process, so the external drives' process and the VMs/LXCs' each fill the whole bar. While a job runs, or its result is on the gauge, the stages before the one the job began in (`JOB_FIRST_STAGES`) count whole and each of the job's stages counts by how far its phase got (`phaseFraction()`), the running step at its live percent: the rsync's or vzdump's percent moves the bar through its stage's share, and a failed or cancelled job leaves the bar where it stopped. With no job on show, the stages done in a row from Type count whole, up to the first that is not; Type, which is always picked, counts only with a stage after it, so a fresh start is an empty bar.

**Stage states.** `stageStates()` works out each stage's state, its line of text and whether it is hidden, one function per stage. A state is `waiting`, `open` (its controls are shown), `working`, `done`, `failed` or `skipped`. Each fact is shown in one place: a working stage has no line, as the gauge names the phase, and a count of drives is on the stage that changes it (connected on Attach, unlocked on Unlock).

- **Attach** is done once a drive is connected, or while a job runs or its result is on show (the run got past it). It keeps its check button while no job runs, so a drive added or unplugged since can be checked for, and it is failed, still open, when a check found no drive.
- **Unlock** is done once a drive is unlocked, and keeps the passphrase box for a drive left locked (one connected since) unless a job runs. A drive whose space the host has not written yet says it is calculating while the host is busy, and is left out after that.
- **VMs backup** and **LXCs backup** are one phase each of the VM backup job. While it runs, the phase running is working, one before it shows its outcome and one after it waits. A phase is ok when every guest of it was backed up, cancelled when a step was, and failed otherwise; a phase a cancelled job never reached says Not started. With no job on show, the VMs backup stage holds Start and the LXCs backup stage waits on it.
- **Eject** stays done, saying how many drives it ejected, while every drive is locked; an eject that left a drive unlocked (busy) stays failed with Eject now.

A status read that finds every drive unplugged after an external drive job starts the window over (`resetWhenUnplugged()`), once per job and only from a status the host wrote after the job ended, and says so in the log.

**Drive details.** Pressing an unlocked drive opens the Disks window as that drive's view (`openDisksWindow({ backupPool, frame, onBack, onClose })`) in the wizard's place, the wizard hidden but still reading. `frame` is the wizard's size, which the view keeps throughout, its loading gauge centred in it (`LoadGauge`'s `keepSize`), so the window never changes size between the two. The view shows the pool alone, a Backup node first under it (the last backup, the shares, free space and size, the pool's ZFS health, the `<pool>/extbkp` mount point, its scrub and its data errors, drawn unshaded), then its devices, each disk open to its SMART data, every open row and detail unshaded. Back shows the wizard again; Close, or closing the wizard, closes both. A job keeps running when the wizard closes, and a wizard opened later reads the whole log and picks it up. The API refuses a start while another job runs, and a second press while a start is in flight sends nothing.

`openDisksWindow(actions)` takes `onBack` (its Back; from the Server options, the main panel) and `onClose` (run after its Close). `backupPool` makes it one backup drive's view and is the wizard's own pool row, `{ name, lastBackup, shares, free, size }`; `frame` is `{ width, height }` in px, a fixed size the window keeps throughout, its loading gauge included. A pool the host no longer lists (detached meanwhile) is drawn as a row saying so, under the Backup node.

### VMs window

`vms.js` (`openVmsWindow({ onBack })`, `styles/vms.css`) starts and shuts down the Proxmox guests and reboots the reboot-only ones, through `/api/vms/…` and the host's `vm-control.sh` (see `../README.md`, *VMs window jobs*, for the guest lists).

- One tile per exposed guest, lowest id first, showing its type, name, state and job. A guest's policy sets its control: a full guest (`onOffGuests`) gets a toggle switch that starts it and shuts it down cleanly; a reboot-only guest gets a Reboot button that asks first; a view-only guest gets no control. The window offers no force stop and no reboot of a full guest, though the API and host take both.
- A guest is up once its SSH server answers (an `SSH-` banner), or a ping for one in `pingTestOnlyGuests`.
- Controls are disabled while a job runs, while Proxmox holds a lock, or while the API does not answer; Reboot also needs the guest running.

It reads `GET /api/vms/status` on opening, after each action, on Refresh, and again `POLL_MS` after each read lands while open. The polling pauses with the activity timer (`pauseVmsRefresh()` / `resumeVmsRefresh()`). Each read has the host write a fresh status. Tiles are redrawn only when the guest set changes (id, type, name or tag); otherwise they are updated in place, so a switch being dragged stays put, and only what changed is written (`setClassName()`, `setText()`), so a poll that brings nothing new touches nothing. A press shows the tile busy until the host's job has begun (its `started` at or after the API's `requested`; an exception when it never does). API refusals come back as a sentence, shown as a notice. Jobs continue after the window closes.

**Tile indicators.** A tile's indicator is the LAN Scanner's: a blue SSH once the guest's SSH server answers, green once a ping answers for a guest the host checks by ping, a yellow ring turning while a job runs, a yellow ! while the guest runs and does not answer, and a grey ring while it is stopped (`guestLook()`, which also says where the switch stands and whether the controls are locked). A start or reboot counts as done once the guest's SSH (or its ping) answers. Until the first read lands, the loading gauge stands alone in the window.

### Disks window

`disks.js` (`openDisksWindow({ onBack })`, `styles/disks.css`) shows the host's pools, vdevs, datasets, ext4 file systems, drives with SMART data, and the `tank/datastore` snapshots, as one tree, from `GET /api/disks/status` (`disk-status.sh`, see `../README.md`, *Disks window status*).

- The pools come first (with their vdevs, disks and datasets, and under the `tank/datastore` dataset its snapshots, grouped by zfs-auto-snapshot label with each label's keep count), then the ext4 file systems, then "Other drives" (a drive the host read that is in neither, kept as a fallback). The host finds the drives itself (`DRIVE_PATHS` in `disk-status.sh`), with no list to keep.
- Pressing a drive shows its serial number and firmware over its SMART summary (the row itself shows no serial), and "All attributes" shows its table.
- `diskHealth()` decides health. A drive fails on SMART FAILED, a pending or uncorrectable sector, an attribute failing now, or a ZFS state not ONLINE. It warns on reallocated sectors, logged errors, CRC errors, heat (one limit for a disk, a higher one for an SSD), a failed self-test, wear near its end, or ZFS errors. The limits are constants at the top of `disks.js`.
- `hasReading()` hides readings a drive does not give, and zeros, except error counts, where none is a real reading. Temperatures are shown in °F (`fahrenheitText()`).
- The backup wizard opens it as one backup drive's view (see *Backup wizard*, *Drive details*); `disk-status.sh` reads SMART for the disks of every imported pool, so an attached backup drive's disks show here too.
- The width is measured after each read with every node open (`fitWindowWidth()`), so expanding never resizes the window; what is open stays open across a Refresh.
- The tree is built once for each status read (`windowTree()`), and the width measure and every draw of a row opened or shut share it; what is open is kept apart from it (`disksWin.turned`).

It reads on opening and on Refresh only; a press during a read joins it.

**Tree nodes.** The tree is an array of nodes, `{ key, row, children, defaultOpen, detail }`. `key` names the node in the open state (`disksWin.turned` holds the keys of the nodes turned from their `defaultOpen`). `row` is what `treeRowMarkup()` draws, `{ state, icon, name, title, tag, sub, right, top }`: `state` the indicator, `title` the name's tooltip, `tag` a label after the name, `sub` the line under it, `right` the text at the right, and `top` true for a row with a line over it. `detail` is a function that draws what opens under the row (a disk's SMART data, or a backup drive's details), shaded with its row unless the node's `plain` is true, as in a backup drive's view.

### UPS window

`ups.js` (`openUpsWindow({ onBack })`, `styles/ups.css`) shows `apcupsd`'s readings from `GET /api/ups/status` (`ups-status.sh`, see `../README.md`, *UPS window status*): a state banner, a tile each for Charge, Runtime, Load, Input, Output and Battery, and the transfer count with the last transfer's reason.

- The state comes from apcupsd's STATUS words, matched against `STATE_LOOKS` in order.
- Load in watts uses the UPS's NOMPOWER, or `NOMINAL_WATTS` (the SC620's rating) when the UPS gives none.
- A tile warns when its reading is past a limit: Charge and Runtime on battery or at the shutdown point, Load when it is high, Input outside its transfer band, Battery when apcupsd says to replace it.
- An `error` from the API (no reading) hides the tiles.

It reads on opening and on Refresh only.

### Status window

`pvestatus.js` (`openPveStatusWindow({ onBack })`, `styles/pvestatus.css`, reusing `ups.css`'s classes) shows the Proxmox host's state from `GET /api/pve/status` (`pve-status.sh`, see `../README.md`, *Status window status*): a hero with the Proxmox logo (`img/proxmox.svg`, left as Proxmox drew it), the version, a health summary, the addresses and the busiest process, then a tile each for CPU, Memory, Fans, CPU temp, Network and Uptime. A pressed tile grows into a detail view over the tiles (`GROW_MS`); collapse, Back or Escape shrinks it, and Refresh redraws it in place. Processes belonging to a guest are named after it. Temperatures arrive in °C and are shown in °F. It reads on opening and on Refresh only.

### Network icon and Wi-Fi selector

Pi pages only. `WiFiNavIcon` (`wifistatus.js`) reads `wifistatus` once at load and again only on a press. It shows Ethernet while `LINK|ethernet`, otherwise the Wi-Fi signal, the hotspot, or no network. Pressed, Ethernet opens a one-line menu; anything else opens the Wi-Fi selector, and every status the selector reads redraws the icon (`openWiFiSelector({ onStatus })`).

The Wi-Fi selector (`wifisel.js`, loaded through `loadWiFiSelector` in `topnav.js`) manages the Pi's Wi-Fi. On a new Pi, reached on its hotspot, it is how the Pi first joins a network.

- **Hotspot switch**: on runs `apd`; off runs `wifijoin` with no settings, which rejoins the saved network. It is locked until the mode is known, while switching, and while Wi-Fi is off.
- **Network list**: one row per network name, from `wifilist`, using the strongest access point. Hidden networks are left out. The Pi's client profile is WPA-PSK on 2.4 GHz only, so a network that is 5 GHz only, Enterprise, open or WPA3 only is shown but cannot be joined. In hotspot mode the list is the scan kept before the hotspot started (with its age), or the Pi's reason when there is none.
- **Joining**: a network's page validates the name and the password against Wi-Fi's own length limits (the password may be left empty for the saved network) and asks before connecting. It sends `wifijoin` with URL-safe base64 of UTF-8 `NAME|$|PASSWORD` (or `apd`), then polls `wifistatus` after a first wait, as the Pi drops off the network while it changes mode; each read has a time limit and so does the whole wait, a join's longer than the hotspot's. A `joining` answer keeps it waiting. If the Pi ends up on another network, the join failed: `netmode.sh join` restores the old network. If there is no answer in time, the selector tells the user how to reach the Pi on its new network or hotspot.

Everything is read through `/api/svrcmd`, each command into its own `ram/store/<command>.txt`. The line formats are in `../README.md`, *Networking*.

### HVAC button and thermostat window

**HVAC button.** Each room status read (`core/rooms.js`, see *Device status icons*) passes its `HVAC` field to `onRoomStatusHvac()` in `apt.js`, which `main.js` hands the room's status. `hvacButtonState()` decodes it to `off`, `heat`, `cool`, `fan` or `error`, and `showHvacState()` draws it (`.hvac__icon` rules in `hvac.css`). A sensor fault or a failed status read shows `error`.

**Thermostat window** (`hvac.js`, `openHvacWindow`, `styles/hvac.css`):

- **Humidity / Temperature**: thermometers for a source room picked from the rooms whose config has a `climate` (`climateRoomConfigs()`), kept in `localStorage` `thermo-source` (default: the first such room). Missing readings or `NA` show `--`.
- **Thermostat**: the setpoint, the mode menu (Heat, Cool, Off) and the fan menu (Auto, On). Each menu opens only after a fresh status read. A setpoint press shows at once and is sent through `requestThrottle`, a run of presses sending few commands and the last value always; a press still pending is sent when the window closes. With no status, Up / Down are off.
- **Settings**: the display's text colour (a pick of the thermostat's colours, `lr-thermo1_color_set?value=<n>`), its resting backlight (a slider with the bulbs on its thumb, struck through at the bottom, its moves throttled, `lr-thermo1_backlight_set?value=<n>`), and a read-out box switching between `lr-thermo1_status` and `lr-thermo1_log`.

It reads `lr-thermo1` (plus `roomth` for a bedroom source) on opening and again `HVAC_POLL_MS` after each read lands, in both views. The thermostat's own answer is drawn as it lands (the setpoint, mode and fan), not held for the bedroom's; the Refresh spinner stops and the next read is booked once both have landed. The polling pauses with the activity timer (`pauseHvacRefresh()` / `resumeHvacRefresh()`). All thermostat requests share one queue (`picoRequestQueue()`). Being offline is reported as Not connected, and a refusal (setpoint out of range, cool while the sensor has failed) as an exception. A read that fails is reported once: the reads after it are only logged (`sendCmd`'s `quiet`) until one answers again (`readFailing`).

### Lists window

`lists.js` (`styles/lists.css`), opened from the APT group. `ListStore` holds the data, the file and the edit lock, and `Lists` is the window. The window has two levels, the lists and one list's items, and both support add, rename, multi-select delete and drag re-order. An item is checked only by pressing its round. Unchecked items float to the top; checked ones drag, and every item does while none is checked. A list with more items than `SEARCH_MIN_ITEMS` gets a search box, which hides rows in place. Add puts an unsaved placeholder row first with its name box open, and once named the row keeps that place.

The file's row order is the display order, and an empty list is one line with empty item fields. The first window to open claims the edit lock (`locks/lists.txt`, a `FileLock`), and every other window is read only. Nothing saves on a timer: the file is written on close, when the page is hidden and on unload (on unload the browser is handed the list and then the lock's release as beacons, as iOS Safari often skips the unload, which the lock expiring covers). The floppy disk in the header's left corner shows the save state, green saved, yellow outstanding and red after a failed write, and a press on it saves at once. The lock beside it opens the encrypted lists. The trash in the header's right corner starts delete mode, where it leaves the mode again (a trash with an undo arrow) until rows are picked, then asks before deleting them.

An encrypted list is stored as one row, `LIST_ID|!ENC|0|E1.<iv>.<ciphertext>|0`. While the encrypted lists are locked, its blob stays in memory undrawn and is written back untouched. A list added while the encrypted lists are open is one of them. Changing the password opens every encrypted list with the old key, seals it under the new one and writes the file; if that write fails or is never made, the old blobs are put back, so the file and the password record cannot disagree.

### Doorway camera

`camera.js` (`styles/camera.css`), opened full screen from the APT group's Doorway button. `CameraView` plays the API's relayed fragmented MP4 (`camstream.js`) through Media Source Extensions, with no transcoding. The first frame shows as a still while the stream loads, the camera's rotation (the `X-Camera-Rotation` header) is applied as a CSS transform, the stream stops while the tab is hidden, and only a short stretch of video is held in the buffer. Video arrives a frame at a time but unevenly over Wi-Fi, so playback sits `TARGET_DELAY_S` behind the newest frame: it starts, and starts again after a stall, as soon as that cushion is in (checked on every append), corrects drift by playing slightly off speed on an averaged lag, and seeks only when far behind. Until the video first plays a black cover hides it, as iPhone Safari in Low Power Mode draws its own play button there, under the status. Where the browser refuses to play without a tap, the status asks for one and a tap on the picture starts it.

**The camera relay.** ffmpeg only repackages the camera's H.264 (`-c copy`), with nothing decoded or encoded, so a relay costs little. The video is sent a frame at a time, each frame its own MP4 fragment, as soon as ffmpeg has it; `camera.js` keeps a short cushion of it, so playback stays smooth while frames arrive unevenly over Wi-Fi. The newest whole groups of pictures are kept, so a viewer joining a running relay gets enough video at once to start playing. A viewer whose connection cannot keep up is skipped forward to the next keyframe rather than buffered for, so a slow phone never grows the server's memory. Stopping ffmpeg a short while after the last viewer leaves (`STOP_DELAY_MS`) lets the camera release its own sensor and encoder.

The response headers carry what the page needs before it can play: `X-Camera-Codec`, the MediaSource codec string, and `X-Camera-Rotation`, the clockwise degrees to turn the picture, read from the H.264 display orientation message the camera sends (`rtspcam -r`) unless the camera's row in `CAMERAS` sets it. lighttpd must pass the response through as it arrives instead of buffering it (`server.stream-response-body` for `/api/camera/`, in `automate/config/lighttpd.conf`).

The fMP4 helpers read just enough of ffmpeg's output for the relay to work without decoding: `BoxReader` cuts the byte stream into whole boxes, `readVideoConfig()` takes the codec string from the `moov`, and `inspectFrame()` says whether a fragment holds a keyframe and, until one has been found, a rotation. Only box headers and the first byte of each NAL unit are looked at.

## Rooms and devices

Each room module (`livingrm.js`, `bedrm.js`, `bathrm.js`) exports its config (`LIVING_ROOM_CONFIG`, `BEDROOM_CONFIG`, `BATHROOM_CONFIG`) and holds its button listeners, menus and windows; `main.js` only collects the configs into `ROOM_CONFIGS` (in room menu order). A config has a key, a name, an icon, a volume target, a grid template and `climate`: `{ target, cmd, fields }` (a command and the positions of temperature and humidity in its `~` reply), or null. A room with a `climate` appears in the thermostat window's Source menu automatically.

The key names the room on the page (`localStorage`, the volume buttons); `apiName`, the room's module name (`livingrm`, `bedrm`, `bathrm`), names its routes: `/api/<apiName>/status`, `/api/<apiName>/scenes/<scene>`, and one route per device, `/api/<apiName>/<device>/<command>`, the device's route being each command's target in the room's module (`livingrm/lamp`). Switching rooms closes open menus, swaps the grid, hides or shows the groups the rooms hide themselves (see *Hiding groups*), saves the choice and restarts the room status.

Each room lists its grid as one table of rows, in grid order (`LIVING_ROOM_DEVICES`, `BEDROOM_DEVICES`, `BATHROOM_DEVICES`), which `core/rooms.js` draws (`roomGridTemplate()`) and binds (`registerRoomGrid()`): a row is a power menu button (`power`, with `slider: 'always'` or `'while-on'` when its menu has a slider under its switch, and `part` when it has a row for a part of the device, see *Dynamic menus*), a plain button (`button`), a dropdown button (`dropdown`), the volume cluster (`volume`) or a separator (`sep`), so a new button is one row. The buttons come from `dropdownButtonTemplate()` and `gridButtonTemplate()` (`buttons.js`) and `powerButtonTemplate()` (`devicemenus.js`, with `powerListeners()`). The two amp rooms share the volume buttons, subwoofer mode and volume popup from `volctrl.js` (`volumeButtonsTemplate`, `volumeButtonListeners`, `sendVolume`).

| Room | Key · API name | Volume target | Room status reads (device id → its button) |
| --- | --- | --- | --- |
| Living Room | `lr` · `livingrm` | `livingrm/stereo` (the LEDwall's serial line) | Floor Lamp `floor-lamp` and Floor Accent `floor-accent` → Floor, Desktop PC `desktop` → Desktop, Stereo System `stereo` → Stereo |
| Bedroom | `br` · `bedrm` | `bedrm/amp` (the Bedroom Pi), its level shown as a percentage | Ambient Light `ambient` → Ambient (a play while an effect runs, a green dot while lit with none running, a black dot while off), Audio System `amp` → Audio, Desk Lamp `desk-lamp` → Dresser, RetroPi TV `retropi` → RetroPi, Bedroom TV `tv` → TV, Vintage Macs `macs` → Macs, Relax Sounds `relax` → Relax (a play while a sound plays, nothing while stopped) |
| Bathroom | `bthr` · `bathrm` | none | Ambient Light `ambient` → Ambient, Accent Lights `accent` → Accent |

**Grid rows.** A room's table (`LIVING_ROOM_DEVICES`, `BEDROOM_DEVICES`, `BATHROOM_DEVICES`) holds one row object per button, in grid order. The room's `config.template` calls `roomGridTemplate(config, rows)`, and the module calls `registerRoomGrid(config, rows)` once at load, beside the rows.

| Row | Draws | Its properties |
| --- | --- | --- |
| `{ kind: 'power', route, cmd, icon, label }` | A power menu button (`powerButtonTemplate()` / `showPowerMenu()` in `devicemenus.js`) | `route` is the device's API route (`bedrm/hub`) and `cmd` the command its menu reads; the switch sends `<cmd>on` / `<cmd>off`. `slider: 'always'` or `'while-on'` puts a slider under the switch that sends its level as `<cmd>_set`, and `part: { label, icon, cmd }` a row under that for a part of the device, its `icon` green while the part is on, which sends `<part cmd>on` / `<part cmd>off` (see *Dynamic menus*) |
| `{ kind: 'button', template, press }` | A plain grid button | `template` is `gridButtonTemplate()`'s options (`buttonId`, `icon`, `label`), `press` its handler |
| `{ kind: 'dropdown', template, press }` | A dropdown button | `template` is `dropdownButtonTemplate()`'s options (`buttonId`, `icon`, `label`, `menuId`), `press` its handler |
| `{ kind: 'volume' }` | The room's volume cluster (`volctrl.js`), from the config's key | |
| `{ kind: 'sep' }` | A grid separator line | |

A power, button or dropdown row may also name `status` (a device id of the room's status, or an array of two for one split icon), a button or dropdown row with one status a `statusKind`, and a row with no status `refresh: true` (see *Device status icons*, *The link*, *Kinds* and *Which picks*). The grid builder adds them to the button's template as `statusIds`, `statusKind` and `statusRefresh`.

### Device status icons

A button shows the state of its device as a status icon, a small dot in its upper right corner (half a menu indicator's size): green on, black off, red an error. A button with two devices (Floor: the lamp and its accent LED) shows them as one dot split down the middle, the first device its left half and the second its right. There is no status light in the top bar and no device list behind one.

- **Statuses.** The page keeps two statuses current this way, the room's (`RoomStateManager`, `core/rooms.js`, server only) and the Pixels' (`PixelsStateManager`, `pixels.js`, see *Pixels*). Both extend `StatusRefresher` (`core/status.js`), which holds everything below but the request itself: the timing, the quick reads after a pick, the retries, the painting, the failure reports and the idle state. A status gives it `readStatus()` (its one request) and `showReading()` (which hands the devices to `showDevices()`). Each status has a request and timers of its own, so they are read side by side and neither waits for the other, and each paints only the icons of its own status scope: the part of the page drawn with `statusScopeAttribute()` (`data-status-scope`, on the room group, and on the Pixels group and the text scroller).
- **One request.** `RoomStateManager` (`core/rooms.js`) reads the room on screen with one request, `/api/<room>/status`, at the refresh interval (`REFRESH_INTERVAL`), and once the room selector rests on a room. The API collects every device and answers them as an array, `devices: [{ id, name, value, status, unanswered }]`; the page asks no device itself. Each read's `HVAC` field is handed to the HVAC button.
- **The link.** A device's `id` in that array is what links it to a button: the grid row of the button names it as `status` (`status: 'desk-lamp'`, or an array of two, `status: ['floor-lamp', 'floor-accent']`, for one icon split down the middle, left half then right). The button templates draw the icons from their `statusIds` (`statusIconsTemplate()`), each icon or half with the element id `statusIconId()` gives, and the status paints the icon of each device it reads. So a new device status is one `room.addDevice('<id>', '<name>', <reading>)` in the room's status reader (`nodeapi/<room>.js`) and that id on its button's row (`html/apps/<room>.js`).
- **Kinds.** A row with one status may name a `statusKind`, which draws its icon another way in the dot's place and at its size (`STATUS_ICON_KINDS` in `status.js`, drawn by `roomstate.css`); it is painted with the same three states. `playback` is a player's: a solid green play while on (playing), nothing while off (stopped), and the red dot for an error. A player's device also has a `change`, shown ahead of its status as one more state: `starting` while it is on its way to playing (`showStatusIcon(icon, 'starting')`, the play pulsing). The bedroom's Relax button is one (`status: RELAX_STATUS_ID, statusKind: 'playback'`), its device added by `room.addPlayer('<id>', '<name>', <reading>)`, whose reading is `1~<what plays>`, `0` or `starting~<what>`. `leds` is a set of LEDs': a green play while an effect runs, the green dot while lit with none running (a colour, or an effect paused, the device's `change` then `paused`) and the black dot while off. The bedroom's Ambient button is one (`status: 'ambient', statusKind: 'leds'`), its device added by `room.addLeds('<id>', '<name>', <reading>)`, whose reading is the LED state, `lit~level~shown~running`. `marker` is the green dot while on and nothing while off, for a button that only marks that something is so (the Pixels' Picker). The kinds are made of two parts, each a class in `roomstate.css`: one that plays (`playback`, `leds`) and one that is blank while off (`playback`, `marker`).
- **After a pick.** A pick that changes a device reads its status again a moment later, then a few more times, each a longer wait after the read before it lands (`STATUS_QUICK_REFRESH_DELAYS`), and from then at the refresh interval as before, so the icons show what the pick did as soon as the device has done it, a slow device included. Another pick meanwhile starts the run over, and a read on its way at the pick is dropped. A room switch, the refresh stopping or a failed read ends the run. `reportStatusPick()` (`status.js`) spots the pick, from every click's target and from the switch and slider rows, and tells the page through the handler `main.js` gave `setStatusPickHandler()`, with the status scope the pick was in (`statusScopeOf()`). The page calls `refreshSoon()` on that scope's status alone, or on every status for a pick outside every scope: a scene changes the room's devices and can stop the pixels.
- **Which picks.** Every item in the menu of a button that shows a status icon (a row pressed, a switch flipped, a slider let go). A button with no status icon joins in with `statusRefresh: true` on its template, or `refresh: true` on its grid row: a dropdown or power button for the items in its menu, as the scene buttons (Lights, Room, All Rooms) are, and a plain button for its own press. An item that turns nothing on or off is left out: a row written in a template takes the class `STATUS_NO_REFRESH_CLASS`, and a drawn row takes `noStatusRefresh: true` (the bedroom Ambient's Picker, which only opens the colour picker). The other menus (Inputs, More…) report nothing.
- **No animation.** An icon changes at once as its reading lands; nothing spins, counts down or fades, but for a player's icon, which pulses while the player is starting. A room just drawn shows no icons until its status lands.
- **Idle.** When the activity timer stops the refresh, every icon keeps its last state but turns mostly transparent (`idleStatusIcon()`, `--status-idle-opacity` in `roomstate.css`), so it is not taken for live; the next click reads again.
- **Retries.** A device the API marks `unanswered`, or a read whose request failed as a whole, is not shown at first: the icons keep what they showed, nothing is reported, and the room is read again shortly after (`STATUS_RETRY_DELAY`). Only once a run of reads has gone unanswered (`STATUS_READ_ATTEMPTS`) is it an error, shown as below. An answer in between starts the count over, as do a room switch and the refresh stopping; any other bad reading is an error at once. The API marks a device unanswered (`isNoAnswer()` in `nodeapi/rooms.js`) when its reading says it did not answer: a device call that failed or timed out (`commonAPIRequest exception`), or a serial device that sent no reply within `ztermcom`'s wait (`Max response wait time exceeded`), as the living room stereo does for some seconds while it starts up and while it shuts down, holding every serial command meanwhile. The retries are set to span longer than that, so a stereo turned on or off shows its new state with no error.
- **Errors.** A device whose reading is neither on nor off turns its icon red, as does an icon whose id the status does not have. A read that fails as a whole turns every icon red, shows the HVAC button's alert and stops the refresh until the next click. Either is reported in the site's one popup (`error.js`): Not connected when every failed device is unanswered or the API did not answer, an exception otherwise. A run of failed reads shows the popup once, for the first; a read with no failure ends the run.
- **Races.** A reply overtaken by a newer read, by the refresh stopping or by a room switch is dropped (`requestGen`, and the room the read was for), so it never paints another room's icons or restarts a stopped refresh.
- **A new status.** Another status kept on buttons is a class extending `StatusRefresher` with a scope name of its own, that scope on the part of the page its buttons are in, and its instance in `statusManagers()` in `main.js`, which starts, pauses and refreshes them all. A subclass of `StatusRefresher` gives `readStatus(quietRequest)`, which makes the status's one request and answers what it read (a reading), or null when the request failed, `quietRequest` true having the failure only logged (`sendCmd()`'s `quiet`); `showReading(reading)`, which shows a reading, its devices through `showDevices(statusName, devices)` and whatever else it holds; and, optionally, `showReadFailure()`, called once the request has failed for good, which turns every icon of the scope red unless the subclass shows the failure another way (the room's also shows the HVAC button's alert). The page drives a status with `showStatus()` (reads and books the next read), `hideStatus()` (stops, the icons turned idle), `restartStatus()` (reads again at once, as after a room switch), `refreshSoon()` (the quick reads after a pick) and `destroy()`.

### Living Room

| Button | Route · command |
| --- | --- |
| Lamp | `livingrm/lamp`, the Pico `lrmlamp1`: `wl1_dual` on/off + brightness (`slider: 'always'`) |
| Desktop | `livingrm/desktop`: `wkststate`, ping, then the PC power relay; Waking... / Sleeping... until it is done |
| Ceiling | `livingrm/ceiling`: `clr1`, no controller yet, so its menu shows Error |
| Volume − · mute · + | `livingrm/stereo`: `voldwn`, `volmute`, `volup` |
| −5% · +5% | `livingrm/stereo`: `voldwnc`, `volupc`; in subwoofer mode `subdwn_fast`, `subup_fast` |
| Stereo | `livingrm/stereo`: `hifistate` |
| Volume | `livingrm/stereo`: `voldisplay` (nothing in subwoofer mode) |
| Inputs | `livingrm/stereo`: `curinput`: Auto, USB, Phono, Optical, Coaxial, Aux |
| More… | `livingrm/stereo`: `curhpfvollim`, `togglehpf`, `vlimit`; Subs Gain switches the volume buttons to `sub…` |

### Bedroom

| Button | Route · command |
| --- | --- |
| Ambient | The ambient lights (the LED strip on the bed), `bedrm/bed`, through the bedroom hub. One request, `bed_leds`, reads their state, which the API has decoded and checked (`lit~level~shown~running`, see *Commands*), read with `ledState()` (`leds.js`, whose rules also mark the Pixels buttons' status icons and menus), and every row is drawn from it (`showAmbientMenu()`): Off (`bed_leds_off`) only while the lights are on and Pause (`bed_leds_pause`) only while an effect is running (`ledPowerRows()` in `leds.js`, the rows the Pixels' Controls menu shares), the brightness slider (`bed_leds_set?value=<n>`, the level kept lit or off), Picker, which opens the colour prompt (`bed_leds_hex_set?value=<RRGGBB>`), its palette green while the lights show a colour, and the effects (`AMBIENT_EFFECTS`, `[command, name]`), each with an indicator (`ledEffectIndicator()`, shared with the Pixels' Effects menu): a green play on the one running, a green dot on one paused with the lights still lit, a black dot on every other. An answer that is no state (the bed board not answering, one with older firmware, or a state the API found invalid) shows Error over Off, Pause, Picker and the effects, unmarked, with no slider |
| Relax | The relax sounds, on the Bedroom Pi, `bedrm/relax`, drawn with no request (`showRelaxMenu()`) from the player's reading the button's status icon was last shown with (`statusIconReading()`): the room status's `relax` device, which is the Bedroom Pi's own answer (`1~<sound>` playing, `starting~<sound>`, `0` stopped, read with `relaxState()`), or a pick's. A Stop row (`stop`) only while a sound plays or starts, then the sounds in `RELAX_SOUNDS` (`opts.js`), each playing its sound (`play?sound=<sound>`) and each with an indicator as the Ambient menu's effects have (`relaxSoundIndicator()`): a green play on the sound playing, the play pulsing on one starting, a black dot on every other. With no reading (nothing read yet, or an error) the page cannot tell, so Stop is there and no sound has an indicator. The button's status icon is a green play while a sound plays and nothing while none does; a sound picked paints it starting at once, pulsing, and Stop takes it away at once, each with the reading the player will give, so a menu opened straight after marks the pick, and the room status read soon after shows what the player did. Any answer but `OK` is reported (`sendRelax()`) |
| Dresser | `bedrm/hub`: `brlamp1` |
| Volume − · mute · + | `bedrm/amp`: `vol…`, on the Bedroom Pi amp |
| TV | `bedrm/pc`: `brpc_dual`, the bedroom PC with its display: on wakes the PC and turns the display on, off puts the display in standby and sleeps the PC; under the switch, the slider, there only while the display is on (`slider: 'while-on'`), sets its brightness alone, the bottom of the slider the display's lowest brightness; under it, while the PC is awake, the Monitor row (`part`), a monitor after its label, green while the display is on, a pick putting it in standby (`brpc_displayoff`), and in its own colours while it is in standby, a pick turning it on (`brpc_displayon`), the PC staying awake; Waking... / Sleeping... until it is done |
| Audio | `bedrm/amp`: `ampstate` |
| Bed | Opens the Bed Adjustment window (`bedPrompt()`): `bedrm/bed`: `bed_adj_up`, `bed_adj_dwn`, through the bedroom hub |
| Macs · RetroPi | `bedrm/hub`: `brmacs`, `retropi` |
| Inputs | `bedrm/amp`: `inputstate`: USB, Coaxial, Optical, Aux |

### Bathroom

| Button | Command |
| --- | --- |
| Accent | `bathrm/light`: `bthr-light1_accent_menu` (`level~mode~state`), slider `bthr-light1_accent_set?value=<n>`, mode `bthr-light1_accent_mode_set?value=<mode>` |
| Ambient | `bathrm/light`: `bthr-light1_main_menu` (`mode~state`), mode `bthr-light1_main_mode_set?value=<mode>` |
| Settings | Motion sensor settings window (below) |

Scenes: the bathroom's `lights-on` and `lights-off` are its `on` and `off`; the other rooms' `lights-on` leave it out. Its `off`, `lights-off` and `/api/scenes/all-off` send `bthr-light1off`. Its `on` and `/api/scenes/all-on` set both lights to Stay On.

## Bathroom light

A Pico W (`bthrlight1`; firmware and API reference in `../pico/BathroomLight/`, which hold the command codes, the settings' ranges and their defaults) driving the **accent** light (LED0, dimmable PWM), the **main** light (LED1, on / off) and a C4002 mmWave sensor. It keeps a clock, set from `GET /api/time` at boot and again from time to time. All site code is in `bathrm.js` (`styles/bathrm.css`).

**Modes** (per light): Stay On, Automatic, Keep Off. In Automatic, motion within the light's trigger distance turns it on, and nobody detected for the off delay, one for both lights (`bthr-light1_delay`), turns it off. Presence hold is always on: anyone within the farther of the two distances keeps every lit light on, so the lit lights turn off together. Keep Off holds the light off through motion until its mode changes. Any mode change clears the light's zone and the off-delay countdown for it.

**Day and night distances** (set in the settings window, below): each light has a day trigger distance (`_range`) and a night one (`_night_range`). Day and night mode (`bthr-light1_daynight`, one for both lights) is off by default, where each light goes by its day distance at all hours; on, each goes by its night distance from the night's start (`bthr-light1_night_start`) up to its end (`_night_end`). Each is a clock value, hours × 100 + minutes with no leading zeros (2230 is 22:30, 0 midnight); an end before the start runs past midnight, and a start equal to the end is never night. While the light's clock has never been set the mode acts as off, though the setting stays on. `bthr-light1_config` is unchanged, its two distances always the day distances.

**Commands to a light**:

- On (`bthr-light1on`, `_accenton`, `_mainon`): in Automatic, lights it only while someone is within its distance.
- Off (`_accentoff`, `_mainoff`, the bathroom's `off` and `lights-off` scenes, `all-off`): turns Stay On into Keep Off; in Automatic, turns the light off and clears its countdown, so the next motion lights it again.

**Accent level** is the on level, kept while off. **Room status** reads `bthr-light1_states` (`accent~main`), which reports where a fade is heading from the moment it starts.

### Settings window

`bathroomSettingsPrompt()`, filled from `bthr-light1_config`, `bthr-light1_daynight_config` and the light's clock (`bthr-light1_time`), read one after another. A **Day / Night Mode** box and an **Off delay** box, each for both lights, stand over one folding box per light (`BTHR_GROUPS`), Ambient (main) and Accent. The window is wider than the other settings windows (`#bthr__prompt` in `bathrm.css`), so the longest label fits on one line, its three buttons sized to span it.

- **Folding boxes.** Both lights are folded each time the window opens, showing a one-line summary of their settings (`bthrShowSummary()`: "4.9 ft · Long fade"). A press anywhere on a folded light unfolds it, and a press on an open light's title folds it, each light on its own (`bthrToggleGroup()`); the state is not kept. Open, a light has its trigger distance, plus the accent's fade time (`BTHR_FADE_TIMES`).
- **Day / Night Mode box.** Its `ToggleSwitch` turns day and night mode on and off (`bthr-light1_daynight_set`). On, with the light's clock set, it shows the night's end and start as two sliders, "Daytime begins at" over "Nighttime begins at", each over the day in steps (`BTHR_CLOCK_STEP_MINUTES`; a time set between two steps shows as it is), read out as 12 hour times, and under them whether it is day or night on the light now, with its clock's time at the right ("Nighttime mode", or "Daytime mode", and "1:20 AM"). That line is worked out on the page (`bthrShowNow()`), from the clock as last read and the night as last confirmed, by the light's own rule, again every few seconds (`BTHR_NOW_REFRESH_MS`) and after each change. Off, the box shows only the switch.
- **Off delay box.** Between the Day / Night Mode box and the lights, always shown and never folded (`bthrDelayHTML()`, group `BTHR_DELAY_GROUP`): one slider, "Lights turn off after", for the delay both lights share (`bthr-light1_delay_set`).
- **Two distances.** While the mode is on and the clock is set (`.bthr--paired` on the settings), each light has two sliders, "During the day turn on within" over "At night turn on within", the sun on the day's thumb and the moon on the night's (`addThumbIcon()`), and its summary gives both, the sun or moon of the distance in effect now in colour and the other grey. Otherwise each light shows its one day distance, "Turns on within". A light's labels and values are sized so the longest label stays on one line beside the longest value.
- **Clock not set.** With the mode on and a clock that was never set (`0~0~0`) or could not be read, the lights show their one day distance, as the light itself uses it, and the Day / Night Mode box shows a red banner in the times' place with a **Set Clock** button. It sends `bthr-light1_time_sync` and reads the clock again a few times, a pause between them (`BTHR_SYNC_READS`, `BTHR_SYNC_READ_MS`), the switch and the button locked meanwhile and the button showing its spinner. A clock still not set brings the banner back and says so in the title. The switch stays usable with no clock, as the light keeps the mode and uses it once its clock is set.

Range and delay sliders run on an exponential curve (`bthrValueFromSlider()`), so the short distances and delays, where a small change matters most, take most of the slider's travel; the night distance uses the day distance's range. Each slider's ends are its setting's `min` and `max` in `BTHR_SETTINGS`, which may be narrower than what the light itself accepts. A value outside the slider's range is shown as it is, with the thumb at the nearer end. Each change is sent on release and confirmed in the title. Log and Sensor switch the window to a read-out of `bthr-light1_log` / `_sensor`. All requests go through one queue (`bthrRequest()`), as the Pico serves one request at a time.

| Setting | Set as | Command |
| --- | --- | --- |
| Trigger distance | A distance, shown in feet or inches and sent in cm | `bthr-light1_accent_range_set` · `bthr-light1_main_range_set` |
| Night trigger distance | The same | `bthr-light1_accent_night_range_set` · `bthr-light1_main_night_range_set` |
| Day and night mode | Off, on | `bthr-light1_daynight_set` |
| Night's start and end | A time of day, sent as a clock value | `bthr-light1_night_start_set` · `bthr-light1_night_end_set` |
| Off delay, for both lights | A length of time, sent in seconds | `bthr-light1_delay_set` |
| Accent fade time | One of the light's fade steps, shortest to longest (`BTHR_FADE_TIMES`); setting it also demonstrates the fade without changing the on state | `bthr-light1_accent_fade_set` |

**Settings table.** Every setting the window reads and sets is one row of `BTHR_SETTINGS`, which the window's markup, its fill from the light's answers and its saves all go through. The window reads the light's settings with two commands, and a row's `source` names the one its setting comes from: `'config'` is `bthr-light1_config` and `'daynight'` is `bthr-light1_daynight_config` (their answers are in *API commands*). `field` is the setting's place in that answer, and `key` its name in its `_set` command (`bthr-light1_<key>_set`, the value as `?value=<n>`). `kind` says how it is drawn and what unit it is sent in: `range` (a distance slider, sent in cm), `delay` (a time slider, sent in seconds), `clock` (a time of day slider, sent as a clock value) or `fade` (a row of dots, one per entry of `BTHR_FADE_TIMES`). `group` is the box the setting is drawn in (`BTHR_DAYNIGHT_GROUP`, `BTHR_DELAY_GROUP`, or a light's id from `BTHR_GROUPS`), `label` its name there, and `name` how a change or an error names it in the window's title. `min` and `max` are a range or delay slider's ends. `period` (`'day'` or `'night'`) puts the sun or the moon on the slider's thumb (`BTHR_PERIOD_ICONS`). A light's two ranges are its day and night distances: the night one is `nightOnly`, shown only while both distances are in use (`bthrShowDayNight()`), and the day one then goes by its `pairedLabel` in place of its `label`.

### API commands

`GET /api/bathrm/light/<command>[?value=<n>]` (`sendLightCommand()` in `nodeapi/bathrm.js`) maps each command to a Pico call, `/api?<cmd>,,<value>~` on the light, from `LIGHT_PICO_CODES`, and the menu reads in `LIGHT_MENU_READS` to several calls in turn. The Pico's own command numbers are in that table alone, and explained in the firmware's reference. A `_set` command takes its value as `?value=`, a whole number, checked by `sendPicoCode()` before sending (`bthrXmit: non-numeric value` / `out-of-range value`); narrower ranges are the Pico's to check. The settings window sends each change with its value the same way (`bthrRequest(command, value)`).

| Website command | Reply |
| --- | --- |
| `bthr-light1on` · `off` | Both lights by their modes; `accent~main` after |
| `bthr-light1_states` | `accent~main`, each on or off |
| `bthr-light1_accent` | The accent's brightness level |
| `bthr-light1_accent_menu` | `level~mode~state`, read with three calls in turn |
| `bthr-light1_accenton` · `off` | The level the fade ends at |
| `bthr-light1_accent_state` | On or off |
| `bthr-light1_accent_set?value=<n>` | The level set, or the kept on level |
| `bthr-light1_mainon` · `off` | The main light's state after |
| `bthr-light1_main_state` | On or off |
| `bthr-light1_accent_mode` · `_range` · `_fade` | One setting |
| `bthr-light1_main_menu` | `mode~state`, read with two calls in turn |
| `bthr-light1_main_mode` · `_range` | One setting |
| `bthr-light1_delay` | The off delay, one for both lights |
| …`_set?value=<n>` of those | The new value, the light refusing one outside the setting's range |
| `bthr-light1_accent_night_range` · `bthr-light1_main_night_range` | The light's night trigger distance |
| `bthr-light1_daynight` · `bthr-light1_night_start` · `bthr-light1_night_end` | Day and night mode, off or on · the night's start · its end, each a clock value |
| …`_set?value=<n>` of those | The new value |
| `bthr-light1_daynight_config` | `mode~night start~night end~accent night range~main night range~night in effect`, the last saying whether the night distances are the ones in effect |
| `bthr-light1_motion` | Nobody, someone still, or someone moving |
| `bthr-light1_config` | `accent range~accent mode~main range~main mode~accent fade~off delay` |
| `bthr-light1_reset` | Puts every setting back to the firmware's defaults; answers as `_config` |
| `bthr-light1_log` · `_log_set?value=<n>` | The rolling log, all of it or its newest n lines |
| `bthr-light1_status` · `_sensor` | Status text, plus the sensor's stored settings |
| `bthr-light1_time` · `_time_sync` | The light's clock, `set~epoch~UTC offset` · asks the server for the time now, answering whether the sync started |

Errors come back as text under HTTP 200: `commonAPIRequest exception` (offline), `commonAPIRequest: invalid response` (value refused), `bthrXmit:` (bad command); a wrong route answers 404.

## Node API

One Express app (`nodeapi/server.js`) listening on the loopback alone, behind lighttpd, run as `nodeapi.service` from `/opt/nodeapi`. Dependencies: `express`, `express-validator`, `jpeg-js`, `pngjs`; on the host it also needs `ping`, `wakeonlan`, `nmap` (through `sudo`) and `ffmpeg`.

Every query value, and every path part of a command route, must hold only the characters `API_TEXT_PATTERN` allows (`utilities.js`: letters, digits and a few marks), or the route answers 400. This is why the UI sends free text (LED messages, URLs, Wi-Fi settings) as URL-safe base64 with `@` for `=`, of its UTF-8 bytes (`base64URLSafeEncodeText()`), so any character can be sent. File names containing `..` are refused. Every command route is a `GET` added with `registerCommandRoute()` (`utilities.js`), answering JSON: a failed command answers its error as text under HTTP 200, a command a device route does not know answers 404 (`UnknownCommandError`) where the room has no error text of its own, and only an exception in the route itself answers 500. A value a command is sent with goes as `?value=`, never in the command's name.

### Routes

| Route | What it does | Answers |
| --- | --- | --- |
| `GET /api/<room>/<device>/<command>?value=` | A device command (see *Commands*); `room` is `livingrm`, `bedrm` or `bathrm` | JSON string |
| `GET /api/<room>/status` | The room's devices and the thermostat (see *Commands*) | `{ devices: [{ id, name, value, status }], HVAC }` |
| `GET /api/<room>/scenes/<scene>` · `GET /api/scenes/all-on` · `all-off` | A room's scene (`on`, `off`, `lights-on`, `lights-off`), or every room's on or off, fire and forget | `"OK"`; 404 for an unknown scene |
| `GET /api/bedrm/relax/play?sound=` · `/stop` | The Bedroom Pi's relax sounds: plays one in a loop (and, once it plays, sleeps the bedroom PC with its display), or stops it | `"OK"`, or why not as text (`relax: cannot read Rain.mp3: …`, `commonAPIRequest exception: …` with the Pi offline) |
| `GET /api/leds/…` | The LED pixels (`ledparser.js`, below) | JSON string or object |
| `GET /api/leds/hosts/status` | What every LED host's pixels show, with each host's brightness and speed, for the Pixels buttons' status icons and the Pixels' Controls and Effects menus: every host asked at once, each given up on after a short wait, shared by every page asking while it is read and for a moment after (`HOSTS_STATUS_REUSE_MS`), and dropped by any LED command. The same route on a LED Pi answers the Pi itself as the one host | `{ hosts: [{ name, value, speed, unanswered }] }`, `value` the host's LED state (`1~128~maze~1`, its level the brightness) or why it has none (`No answer from Kitchen`), `speed` an answered host's speed level (null from a Pi that gives none), `unanswered` true for a host that did not answer |
| `GET /api/weather` | `runWeatherWidget()` | The reading as an object, or `weatherWidget error: …` |
| `GET /api/time` | The server's date, time and time zone (`clock.js`), for a controller that keeps its own clock (the bathroom light asks at boot and again from time to time). Server only | `{ epoch, ms, offset, zone, nextChange, nextOffset }`: seconds since 1970 UTC and the ms past them, the UTC offset in seconds, the zone's name, and the epoch the offset next changes at (daylight saving; 0 for none in the time it looks ahead) with the offset from then on |
| `GET /api/sitelookup?url=` | `runSiteLookup()` for a URL in URL-safe base64 | `{ title, icon }` |
| `GET /api/read?file=&folder=` | Reads `ram/store/<file>.txt`, except `UNREADABLE_FILES` (`bkppwd`, `fusearch`), which answer 404; with `folder=locks`, one of the page's edit locks, `ram/locks/<file>.txt` (`PAGE_LOCK_FILES`: `bookmarks`, `lists`), and no other file there | The file as a JSON string, whole (up to the most `/api/write` takes) |
| `POST /api/write?file=&folder=` | Replaces `ram/store/<file>.txt`, or with `folder=locks` one of the page's edit locks, with the body (text, up to a size limit) | 200, no body |
| `POST /api/upload?action=` | Chunked upload: `start`, `chunk`, `finish`, `abort` | JSON per step |
| `GET /api/camera/<name>` | Live fragmented MP4 (`camstream.js`) | Stream with `X-Camera-Codec`, `X-Camera-Rotation` |
| `GET /api/netscan` | LAN scan as it happens (`netscan.js`) | JSON lines (below) |
| `GET /api/svrcmd?cmd=&out=&arg=` | Runs a server command (`runServerCommand(cmd, arg)`, on a Pi also `wifijoin <arg>`) and follows `ram/store/<out>.txt`, `out` one of the command output files in `OUTPUT_FILES` (`regions`, and the Pi's `wifilist`, `wifistatus`, `wifijoin`, `apd`), never a data file or passfile | JSON lines: `waiting` (`command`), `start`, `text` (whole lines), then `done` (`code`) or `error` (`message`) |
| `GET /api/sysinfo` | This device's details (`sysinfo.js`); concurrent requests share one read | `{ hostname, arch, kernel, uptime, os: { name, version, codename, pretty }, cpu: { model, cores, percent }, load, memory: { total, used } }`; 500 on failure |
| `GET /api/backup/status` | Pools from `ram/store/bkpstatus.txt` and the job in `ram/locks/bkpjob.txt`; with no status yet, asks for a scan | `{ running, state, updated, pools: [{ name, state, lastBackup, shares, free, size }] }` (`updated` null until written; `free`/`size` bytes for attached pools, else null) |
| `GET /api/backup/log?id=&offset=` | The job log `ram/store/bkplog.txt` from `offset`, whole lines, a bounded piece at a time (`MAX_LOG_CHUNK`). `id` is the file's inode; a new job's log or an offset past the end answers from the start with `reset` true | `{ id, offset, size, reset, text }` |
| `POST /api/backup/<action>` | `attach` (passphrase as text body → `ram/store/bkppwd.txt`, readable by its owner alone), `standard`, `checksum`, `standard_eject`, `checksum_eject`, `vms`, `detach`, `cancel`, `status` → trigger `bkp_<action>`; refused while a job runs | `{ result: 'started', action, requested }`, `{ result: 'busy', running }`, or `{ result: 'idle' }` (cancel with nothing running) |
| `GET /api/vms/status` | Has the host write `vm_status`, answers once written; concurrent requests share it | `{ updated, guests: [{ id, type, name, status, rebootOnly, viewOnly, check, answered, uptime, cpus, pveLock, job }] }`, `job` `{ action, phase, outcome, started, phaseSince, running }` or null; 500 when the host does not write it in time (`STATUS_WAIT_MS`) |
| `POST /api/vms/<action>/<id>` | `start`, `shutdown`, `reboot`, `stop` → trigger `vm_<action>_<id>`, after checking a fresh status (policy, busy, Proxmox lock, state). A sent action counts as the guest's job until a status shows it begun (or `QUEUED_WAIT_MS` has passed), so a second request from any page is refused | `{ result: 'started', action, id, requested }` or `{ result: 'refused', reason }` |
| `GET /api/disks/status` | Has the host write `disks_status`; shared | `{ updated, pools, datasets, filesystems, disks, snapshots }` (see *Route answers*); 500 when the host does not write it in time, a longer wait than the other windows', as every drive is asked |
| `GET /api/ups/status` | Has the host write `ups_status`; shared | `{ updated, error, ups: { … } }` (`ups` null when `error` is set; see *Route answers*); 500 when the host does not write it in time |
| `GET /api/pve/status` | Has the host write `pve_status`; shared | `{ updated, host, load, cpu, temps, fans, memory, network, processes, packages }` (see *Route answers*; °C, bytes, Mb/s; unreadable parts null or empty, the reading an input with no sensor gives dropped); 500 when the host does not write it in time |

### Route answers

What the routes with longer answers give, field by field; the host's status files they are read from are in `../README.md`.

**The Disks status.** `GET /api/disks/status` answers `{ updated, pools, datasets, filesystems, disks, snapshots }`, sizes in bytes and times in epoch ms. `updated` is the host's time when it began reading.

| Part | Shape | Notes |
| --- | --- | --- |
| `pools` | `[{ name, health, size, alloc, free, frag, cap, errors, scan: { kind, state, time, errors, percent }, devices: [{ depth, name, state, read, write, cksum, note, disk }] }]` | `scan.kind` is `scrub`, `resilver` or `none`; `scan.state` is `finished`, `running`, `paused`, `canceled` or `none`; `scan.time` is when it ended, or when it began while it runs. `devices` are in `zpool status`' order, `depth` 1 directly under the pool, and `disk` the whole disk's kernel name (`sda`) or null |
| `datasets` | `[{ name, type, used, avail, refer, usedBySnapshots, mountpoint, compressRatio }]` | |
| `filesystems` | `[{ mount, source, type, size, used, avail, disk }]` | The mounted ext4 file systems |
| `disks` | `[{ key, disk, power, serial, model, firmware, capacity, rotation, smart, temp, hours, powerCycles, reallocated, pending, uncorrectable, crc, loadCycles, wearUsed, errorCount, lastTest, attributes }]` | One per drive the host found. `key` is its `/dev/disk/by-id` name; `power` is `active`, `standby` or `missing`; `rotation` is 0 for an SSD; `smart` is `PASSED`, `FAILED` or null; a count the drive does not report is null; `lastTest` is `{ type, passed, hours, status }` or null; `attributes` is `[{ id, name, value, worst, thresh, raw, failed }]` |
| `snapshots` | `{ dataset, keep: { <label>: <count> }, list: [{ name, created, used, refer }] }` | `keep` is how many of each zfs-auto-snapshot label are kept; `list` is oldest first |

**The host status.** `GET /api/pve/status` answers `{ updated, host, load, cpu, temps, fans, memory, network, processes, packages }`. `updated` is the host's time when it began reading. A part the host could not read is null, or an empty list for a list.

| Part | Shape | Notes |
| --- | --- | --- |
| `host` | `{ name, version, kernel, uptime, booted }` | `uptime` in seconds, `booted` in epoch ms |
| `load` | `[1 min, 5 min, 15 min]` | |
| `cpu` | `{ model, cores, threads, mhz, maxMhz, busy, user, system, iowait }` | Its use in %, measured by the host over its sample time (`sampleSeconds` in `pve-status.sh`) |
| `temps` | `[{ chip, label, value, high, crit }]` | In °C; `high` and `crit` are null when the chip gives none. A reading no sensor could give (an unwired input's) is left out, by `TEMP_LOWEST` and `TEMP_HIGHEST` in `pvestatus.js` |
| `fans` | `[{ label, name, rpm, max }]` | `rpm` is null when the sensor has no such fan |
| `memory` | `{ total, available, free, cache, used, arc, swapTotal, swapUsed }` | In bytes; `used` is what is not available, and `arc` the ZFS ARC, which is part of `used` |
| `network` | `{ bond: { name, mode, hash }, links: [{ name, up, speed, duplex, failures }], address: { iface, cidr }, gateway, publicIp, traffic: { iface, received, sent, errors, dropped } }` | `speed` in Mb/s, `received` and `sent` in bytes |
| `processes` | `{ cpu: […], memory: […] }`, each row `{ pid, cpu, memory, user, command, guestId, guestName }` | The busiest by CPU and by memory. `cpu` is % of one thread (null in the memory list), `memory` resident bytes, and the guest is null for one of the host's own |
| `packages` | `[{ name, version }]` | |

**The UPS status.** `GET /api/ups/status` answers `{ updated, error, ups }`. `updated` is the host's time when it began reading, `error` why `apcaccess` gave no reading (or null), and `ups` is null with an error. Otherwise `ups` is `{ name, model, flags, lineV, outputV, lineFreq, load, charge, timeLeft, battV, nomBattV, nomPower, loTrans, hiTrans, minCharge, minTime, transfers, lastTransfer, onBattery, totalOnBattery, battDate, selfTest, serial, firmware, started }`: `flags` is apcupsd's STATUS words as a list (`['ONLINE']`, `['ONBATT', 'LOWBATT']`); voltages are in V, `lineFreq` in Hz, `load`, `charge` and `minCharge` in %, `timeLeft` and `minTime` in minutes, `nomPower` in W, `onBattery` (this time on battery) and `totalOnBattery` in seconds, and `battDate` and `started` in epoch ms. A reading the UPS does not give is null.

**A guest's row.** In `GET /api/vms/status`, `updated` is the host's time when it began reading the guests. A guest's `type` is `qemu` or `lxc`, and its `status` `running`, `stopped` or `paused`. `rebootOnly` and `viewOnly` are its policy (`rebootOnlyGuests` and `viewOnlyGuests` in `vm-control.sh`), and `check` is how the host tells it is up, `ssh` or `ping` (`pingTestOnlyGuests`). `answered` is true or false for a running guest and null for one not running, `uptime` is in seconds, and `pveLock` is Proxmox's own lock on the guest (a backup's, for one) or null. `job` is the guest's last job or null, its `outcome` null while it runs.

An action's `{ result: 'started', action, id, requested }` gives `requested` in epoch ms, which the job's `started` will not precede, so the page can tell the job it asked for from an earlier one. The API holds a sent action as the guest's job (`queuedJobs`) because the host refuses a second job for a guest without a word to the page: its refusal goes to the journal only.

**The backup routes.** In `GET /api/backup/status`, `running` is the job holding the lock (`standard`, for one) or null. In `GET /api/backup/log`, `id` is null while there is no log yet. An action's `{ result: 'started', action, requested }` gives `requested` in epoch ms, which the job's `@JOB` line will not precede, so the page can tell the log of the job it asked for from an earlier one.

**The upload protocol.** All four steps are a `POST /api/upload`:

| Step | Query | Body | Answers |
| --- | --- | --- | --- |
| `start` | `file=<the file's name in URL-safe base64>&size=<bytes>` | none | `{ id, name }`, the upload's id and the name the file will have |
| `chunk` | `id=<id>&index=<n>` | The chunk's raw bytes | `{ received }` |
| `finish` | `id=<id>` | none | `{ name, size }` |
| `abort` | `id=<id>` | none | `{ ok: true }` |

A chunk's `index` has to be the next one expected. A repeat of the chunk already written answers as though it landed, which is what makes the browser's retry of a chunk safe. Chunks are appended to the part file as they land, so a large video is never held in memory, and the upload folder and its part folder are on one file system, so finishing is a rename and a file never appears under its own name half written. The sessions are held in memory only, which is why the part files an earlier run of the API left are deleted as the route is added.

### Modules

| Module | Exports | Notes |
| --- | --- | --- |
| `server.js` | (entry) | The app: its JSON body limit, every module's routes added in turn, and the listener on the loopback. Same file on the server and every Pi |
| `utilities.js` | `wait`, `isNumeric`, `splitByDelimiter`, `padOctet`, `hasCommand`, `numberOrNull`, `textOrNull`, `parseRows`, `parseStatusRows`, `readUpdatedRow`, `processProgramError`, `localPing`, `sendSerialCode`, `serialTaskQueue`, `callGPIO`, `registerCommandRoute`, `queryText`, `badRequest`, `singleFlight`, `heldReads`, `UnknownCommandError`, `API_TEXT_PATTERN`, `EventBroadcast`, `beginEventStream`, `writeLine` | What several API modules share and none of them owns, the same file on the server and every Pi (so a Pi's `controller.js`, `ledparser.js` and `custom.js` use it too); it requires no other API module. In parts. The helpers: `wait(ms)`, the text checks (`isNumeric`, `splitByDelimiter`, `padOctet`) `hasCommand(table, command)`, a table's own entry, and `processProgramError(error)`, a failed program run as one line of text (`Command failed with code 1 (Signal: NONE) : …`), which the rooms' checks know a failed reply by. The status rows the Server windows' routes read: a field as a number or text or null (`numberOrNull`, `textOrNull`), a status file's rows (`parseRows`), and `parseStatusRows(text, status, rowReaders)`, which hands each row to the reader the module's table has under the row's name (`readUpdatedRow` is the `UPDATED` row's, where it is the host's epoch ms). The ping: `localPing()`, one ping, `"1"` / `"0"`, for the room modules and `netscan.js`, waiting `MAX_PING_WAIT` for the reply unless given a time. A Pi's serial line and GPIO: `sendSerialCode(port, code)` sends one code through `ztermcom` and answers its reply, or the failure as text (given up on after `SERIAL_TIMEOUT`), `serialTaskQueue(maxQueueSize)` makes a queue that runs tasks one at a time and refuses one while that many wait, each module's serial line making its own, and `callGPIO(pin, state)` sets an output through the Pi's gposerver. The command routes: adds a validated `GET` command route that answers JSON (see above); `queryText(request, name)` reads a query value as text, `''` when missing. `heldReads(reuseMs)` shares a read by key between every caller while it runs and for `reuseMs` after, until `forget()`: the rooms' status and the LED hosts' status are read through it. The JSON-lines event streams of `netscan.js` and `svrcmd.js`: the answer's headers (`beginEventStream`) and `EventBroadcast`, one stream of events and the pages following it, a page joining late played every event so far |
| `controller.js` | `registerCommandRoutes`, `runServerCommand` | The rooms' status and scene routes, `/api/scenes/…`, every room's device routes, weather, site lookup and the clock (`/api/time`), and the page's file routes, `/api/read` and `/api/write` (`registerFileRoutes()`, with `pagePath()`, which says which files the page may reach); `runServerCommand()` drops a host trigger for `/api/svrcmd`. Server only: Pis install `rpi/controller.js` over it, so a Pi has no file routes, and its page uses none (bookmarks, lists and the Archive are the server page's) |
| `rooms.js` | `DEVICE_ADDRESSES`, `callPico`, `callPicoText`, `sendPicoCode`, `callPiRoute`, `RoomManager`, `sharedRoomStatus`, `forgetRoomStatus`, `startScene`, `pingSwitchedDevice`, `tableDevice`, `registerDeviceRoute` | What the room modules share (its general helpers are `utilities.js`'s): the device addresses, the Pico calls (every device call gives up after `PROCESS_TIMEOUT`), calls to a Pi's own routes through its lighttpd, the room status's devices (`RoomManager`, `addDevice(id, name, value)`, `addPlayer()` for a player and `addLeds()` for LEDs that play effects) and its sharing, the PCs' power (`pingSwitchedDevice()`, see *PC power*), and `registerDeviceRoute()`, which adds `/api/<room>/<device>/:command` (any other command drops the shared room status before it is sent and again once it has ended, as a status read meanwhile may hold the device as it was) |
| `livingrm.js` · `bedrm.js` · `bathrm.js` | `LIVINGRM_ROOM` · `BEDRM_ROOM` · `BATHRM_ROOM` (route, status reader, scenes) and `register…Routes` | One room each: its device routes, code tables, status and scenes (see *Commands*); `livingrm.js` also exports `thermostatState` |
| `ledparser.js` | `registerLedRoutes`, `sendLedCommand` | The `/api/leds/` routes. Fans an LED command out to every `ledHosts` host as the same route, one queue per host with one request in flight; a newer brightness, speed or scene command replaces the waiting one of its kind. `brightness`, `speed` and `color` answer `OK` at once; others wait a short time for the hosts (`ANSWER_WAIT`), then answer `OK` or `No answer from <names>`. `hosts/status` answers a row per host for the Pixels buttons' status icons and menus (see *Routes*), each host's `/api/leds/status` read at once. `hosts` → `[{ url, name }]`; `hosts/<name>/status`, `/brightness?value=`, `/speed?value=` pass on one host's status (`{ effect, state, color, brightness, speed }`, speed null from a Pi deployed before it) or set its brightness or speed. Server only: Pis install `rpi/ledparser.js` over it |
| `ledstatus.js` | `checkedHostStatus`, `answeredHostRow`, `failedHostRow`, `hostLevel` | What the server's and a Pi's `ledparser.js` share: the check of a status pixelserver gave, and the rows of `/api/leds/hosts/status`, an answered host's with its LED state and its speed. A host is lit while it shows something (any state but off), whatever its brightness, as pixelserver's brightness never reaches dark, and its effect runs while its state is active |
| `ledstate.js` | `ledStateText`, `ledStateFields` and the fields' constants | The LED state as text, `lit~level~shown~running`, the one form the bedroom's ambient lights (`bedrm.js`) and each LED host (`ledstatus.js`) answer in: `shown` an effect's name or command, `c` for a solid colour, `0` for nothing. `ledStateFields()` reads it back, null for text that is no state: the bed board's own state is checked with it, and the room status reads the ambient lights' with it |
| `weather.js` | `runWeatherWidget` | Open-Meteo for the place in `weather.json`, each reading kept for a few minutes (`WEATHER_REFRESH`) |
| `clock.js` | `registerClockRoutes` | `/api/time`, from the server's own clock and time zone. The zone is the automate container's, set to `America/New_York` by `../automate/config/installer.sh` (a container is on UTC until then). Added by `controller.js`, so a Pi, which installs its own, does not have it |
| `sitelookup.js` · `favicon.js` | `runSiteLookup` · `runFaviconLookup` | A page's title and a small PNG favicon (URL-safe base64, the size the bookmarks menu draws) for a new bookmark; `{ title: "", icon: "" }` on failure |
| `sysinfo.js` | `registerSysinfoRoutes` | `/etc/os-release`, `/proc/meminfo` (container-scoped via lxcfs), CPU model from `os.cpus()` or the board from `/proc/device-tree/model`, CPU use over `CPU_SAMPLE_MS`. Same file on the server and every Pi |
| `netscan.js` | `registerNetscanRoutes` | Events: `start` (`range`), `host` (`{ key, ip, hostname, vendor, mac, online, tracked, ssh }`, resent under the same `key` when it changes), `done` or `error`. `trackedHosts` are checked at once (key `tracked:<name>`): an SSH banner within a short wait, else a ping. `nmap -sn` runs alongside, with a time limit of its own, and its hosts follow (key `ip:<address>`). Requests during a scan join it |
| `svrcmd.js` | `registerSvrCmdRoutes` | One run per output file (`activeRuns`): a request for the command already running joins it and replays its events; a request for another command on a busy file waits. Polls the file (`OutputTail`) and takes the first run whose `@START` is at or after its start. `error` if the command cannot run, has not begun in time (`START_TIMEOUT`), is replaced by a newer run, or runs too long (`RUN_TIMEOUT`). A run is followed to its end even with no page left |
| `options.js` | `LED_HOSTS`, `LED_SHUFFLE`, `TRACKED_HOSTS` | The `opts.json` lists, read once at start |
| `ramdisk.js` | `RAM_DIR`, `STORE_DIR`, `LOCKS_DIR`, `readTextOrNull`, `triggerCommand`, `startHostAction`, `requestHostStatus`, `registerStatusRoute` | The RAM disk the host-status routes trade files in with the host; `requestHostStatus()` drops a trigger and waits for an `UPDATED` at or after the request, `startHostAction(command, details)` drops an action's trigger and answers `{ result: 'started', …details, requested }` (the backup's and the VMs' actions), and `registerStatusRoute()` adds a status route |
| `backup.js` · `vms.js` · `disks.js` · `ups.js` · `pvestatus.js` | `register…Routes` | The Server windows' routes (above). Each reads its status file with `parseStatusRows()` and a table of its own row readers (`STATUS_ROW_READERS`). `vms.js` tracks sent-but-unstarted jobs in `queuedJobs`, so two pages cannot send one guest two jobs |
| `upload.js` | `registerUploadRoutes` | Chunks appended to `/mnt/upload/.part/…`, renamed into `/mnt/upload` on finish; a file's size, the uploads under way at once and a name's length are limited (the constants at the top of the module), executable types refused, abandoned uploads swept after a while, and the part files an earlier run of the API left deleted as it starts |
| `camstream.js` | `registerCameraRoutes` | One `ffmpeg -c copy` per camera in `CAMERAS` (`doorway`, its Pi's RTSP stream), started by the first viewer, shared, stopped a few seconds after the last leaves; keeps the newest whole groups of pictures so joiners start at once. Its fMP4 helpers split ffmpeg's output into boxes and read the codec, keyframes and rotation |

### API lists

`nodeapi/opts.json` is read once by `options.js` at start (a change needs a `nodeapi` restart, which every deploy does) and deployed with the API to the server and every Pi. A pair is `[value, name]`; a pair without a name is named by its value. A missing list is empty and logged, and an unreadable file leaves every list empty without stopping the API.

| List | Rows | Read by |
| --- | --- | --- |
| `ledHosts` | `[url, name]` | Server `ledparser.js`: every LED command, `/api/leds/hosts` |
| `ledShuffle` | Effect command | Server `ledparser.js` for Shuffle; each LED Pi's `rpi/ledparser.js` for a local shuffle |
| `trackedHosts` | Host name | `netscan.js` |

### Commands

Device addresses are in `DEVICE_ADDRESSES` at the top of `rooms.js` alone (the hosts are listed in `../README.md`, *Network and hosts*): the thermostat, the LEDwall (`lrxmit`), both PCs (the bedroom PC with its MAC, for wake-on-LAN), the Bedroom Pi, the living room lamp and the bathroom light.

Each room module registers its devices' routes, `GET /api/<room>/<device>/<command>`, a `_set` command taking its value as `?value=<n>`; `controller.js` adds every room's status and scenes from the room's `…_ROOM` export.

| Route | Does |
| --- | --- |
| `/api/livingrm/status` · `/api/bedrm/status` · `/api/bathrm/status` | All the room's devices and the thermostat at once, on one request: `{ devices: [{ id, name, value, status }], HVAC: { running, sensor, reply } }`. `id` is the one a button on the page names to show the device's status icon (see *Device status icons*), `value` the device's reading, `status` true on, false off, or null for a reading that is neither (an error), and `unanswered` true for an error that says the device did not answer (see *Device status icons*, *Retries*); a player (the relax sounds) also has `change`, `starting` or null, and a set of LEDs (the bedroom's ambient lights, whose `value` is their LED state) `paused` while lit with no effect running, or null. Shared by every page asking for the room while it runs and for `ROOM_STATUS_REUSE_MS` after (`sharedRoomStatus()`); any device command drops the shared reads, as it is sent and again once it has ended, and a scene once its sends have ended |
| `/api/<room>/scenes/on` · `off` | The room's scene, fire and forget; answers `OK` |
| `/api/<room>/scenes/lights-on` · `lights-off` | The room's lights: the living room lamp's two channels (off also stops the LED pixels), the bedroom's dresser lamp and ambient lights, the bathroom's `on` / `off` |
| `/api/scenes/all-on` · `all-off` | Every room's `on` / `off` scene |
| `/api/bedrm/relax/play?sound=` | Plays the sound on the Bedroom Pi, waiting for its answer longer than a device call is given (`RELAX_PLAY_LIMIT`), as the Pi reads the file and starts the player first, and sleeps the bedroom PC with its display only once the Pi answers `OK` |
| `/api/bedrm/relax/stop` | Stops the sound |
| `/api/weather` · `/api/sitelookup?url=` | `runWeatherWidget()` · `runSiteLookup()` |

`runServerCommand(name)`, which `/api/svrcmd` calls, drops an empty `ram/<name>.txt` trigger for the host.

**Device calls.** `sendPicoCode(codes, target, value, caller)`, `codes` being `[Pico command, Pico value, reader]`, sends one entry of a Pico code table. A null Pico value means the page's `?value=` is sent (the `_set` commands), as the Pico reads it: a whole number with its leading zeros dropped. `callPiRoute(target, route, queryValues, delimiter, answerLimit)` answers what sits between the reply's first and last `|` (the serial replies), or the whole reply when the delimiter is `''` (the relax status), and a route slower than a device call is given its own `answerLimit`.

**Living room (`livingrm.js`).** `/api/livingrm/stereo/<command>`: stereo codes (`STEREO_CODES`) go to the LEDwall's `/api/serial/stereo?code=`: power (`hifistate`, `…on`, `…off`, `hifitoggle`), inputs (`usb`, `aux`, `phono`, `coax`, `opt`, `autodac`, `curinput`), volume (`volup`, `voldwn`, `volupc`, `voldwnc`, `volmute`, `voldisplay`), `vlimit`, `togglehpf`, `curhpfvollim`, subwoofers (`subup`, `subdwn`, `submute`, `subup_fast`, `subdwn_fast`). `/api/livingrm/lamp/<command>` (`LAMP_PICO_CODES`): `wl1_dual` reads `lamp~backlight`, `wl1_dualon` / `off`, `wl1_led1…` / `wl1_led2…`, `wl1_dual_set?value=<n>` (a whole number, checked by `sendPicoCode()`, or `lrXmit: non-numeric value` with nothing sent). `/api/livingrm/desktop/wkststate` answers the desktop's state (see *PC power*), and its on / off press the LEDwall's power relay (`/api/pc-power/press`). `/api/livingrm/ceiling/<command>` answers every command as invalid, as the ceiling light has no controller yet. An unknown command answers `lrXmit: invalid command`.

**PC power.** Both PCs, the desktop (`wkststate`) and the bedroom PC (`brpc`), are a `pingSwitchedDevice()` (`rooms.js`), which keeps an on or off under way in memory, whoever sent it (a menu, a scene, the relax sounds). The state command answers `1` online, `0` offline, or `waking` / `sleeping` from that command until the PC has done it; each request checks again, with a ping, waited for only briefly (`PC_STATE_PING_WAIT`), as the menu waits on it; the on and off commands wait a little longer, as they act on it. A change not done within its limit is dropped and the ping counts again: each PC has a limit to wake and a shorter one to go down (`DESKTOP_…_LIMIT`, `PC_…_LIMIT`). A command that did not reach its device leaves no change. On and off act only when the ping says the state would change, and never twice for one change, so the desktop's power relay is not pressed again while it boots. The bedroom PC counts as awake once its display is on too (`displayIsOn()`), and each check while it wakes sends its wake-on-LAN again, as one sent while it was still going down is lost. The room status counts a waking PC as off and one going to sleep as on.

**The switched PC.** `pingSwitchedDevice(options)` answers the device's send function, `async (command) => reply`. Its options:

| Option | What it is |
| --- | --- |
| `address` | The PC's address, pinged for its state |
| `stateCommand` · `onCommand` · `offCommand` | The page's three commands for the device (`brpc`, `brpcon`, `brpcoff`) |
| `turnOn` · `turnOff` | What an on and an off do (a wake-on-LAN, a relay press, a sleep request) |
| `wakeLimit` · `sleepLimit` | How long a change may take before it is dropped and the ping counts again, in ms |
| `invalid` | What any other command answers |
| `isReady` | Optional: an async function answering true once a waking PC that answers its ping can be used (the bedroom PC's display being on) |
| `repeatTurnOn` | Optional: true to send `turnOn` again at each check while the PC wakes, for a `turnOn` that is harmless to repeat and may get lost |

An on or off that would change nothing answers `<address> is already online` (or `offline`, `waking`, `sleeping`) and does nothing.

**Living room thermostat.** The SmartThermo (Pico W, `lrthermo1`) is reached through `/api/livingrm/thermostat/<command>` from `THERMOSTAT_PICO_CODES` and checked by `sendPicoCode()`. Its full reference, with the Pico's own command numbers, each code's meaning and each setting's range, is `../pico/SmartThermo/docs/SmartThermo API Command Reference.md`. The setpoint command is `lr-thermo1_target`. The thermostat belongs to no scene. Every room status reads `lr-thermo1` alongside the room (`roomStatusWithThermostat()`) and returns it as `HVAC` (`thermostatState()`), never as a device row, so it never makes a room count as on:

- `running`: the thermostat's running code (idle, heating, cooling or fan only).
- `sensor`: its sensor code (ok, starting, startup lockout, stale or failed).
- When the reply is not a status, `running` and `sensor` are null and the reply is passed on in `reply`.

| Website command | Reply |
| --- | --- |
| `lr-thermo1` | `mode~fan~setpoint~temperature~humidity~sensor~W1~Y1~G~running` |
| `lr-thermo1_temp` · `_humidity` | °F · %, or `NA` |
| `lr-thermo1_sensor` | The sensor code |
| `lr-thermo1_relays` | `W1~Y1~G`, each closed or open |
| `lr-thermo1_running` | The running code |
| `lr-thermo1_config` | `mode~fan~setpoint` |
| `lr-thermo1_target` · `_mode` · `_fan` | One setting |
| `lr-thermo1_target_set` · `_mode_set` · `_fan_set`, `?value=<n>` | Sets the setpoint (the thermostat refusing one outside its range), the mode (off, heat, cool) or the fan (auto, on) |
| `lr-thermo1_color` · `_backlight` | The text colour · the resting backlight |
| `lr-thermo1_color_set` · `_backlight_set`, `?value=<n>` | The colour, one of the thermostat's own (saved) · the backlight, a perceptual level (not saved: every start goes back to the firmware's own) |
| `lr-thermo1_reset` | Puts the settings back to the firmware's defaults; answers as `_config` |
| `lr-thermo1_log` · `_log_set?value=<n>` | The rolling log |
| `lr-thermo1_status` | The full status with current errors |

**Bedroom (`bedrm.js`).** `/api/bedrm/hub/<command>` (`HUB_CODES`) sends codes to the bedroom hub through the Bedroom Pi's `/api/serial/hub?code=`. A status code answers one digit per device (the dresser lamp, the Macs, the RetroPi); the room status sends it once and decodes them all (`bedroomHubStatus()`, which knows each device's digit and what an on digit is). The hub also has `roomth` (`temperature~humidity`). `/api/bedrm/bed/<command>` (`BED_CODES`): `bed_adj_up` / `dwn` / `stop`, `bed_leds`, the ambient lights' state, `lit~level~shown~running`, which the API decodes from the bed board's own (`readLightsState()`, `decodeLightsState()`): lit or not, the brightness level kept lit or off, shown the command of the effect selected (`bed_leds_au`; the board names it by its own command number, which the API looks up in `BED_CODES`), or, as the board gives them, `c` for a solid colour and `0` for nothing, and running set while that effect animates, clear while paused or with none: `1~233~bed_leds_au~1` aurora running, `1~120~c~0` a colour, `0~255~0~0` off. A reply that does not have the state's fields (the board not answering, or one with older firmware) passes through as it came, and one whose fields do not check out answers `brXmit: invalid lights state: <reply>`; the board's fields are in `../brpi/BedroomHubExt/BedroomHubExt Serial Command Reference.md`. Then `bed_leds_rb` / `cy` / `sw` / `st` / `au` / `cm` / `rp` (rainbow, cycle, sweep, stars, aurora, comet, ripples) / `off` / `pause`, `bed_leds_set?value=<n>` (a whole number within the level's range, or `brXmit: invalid level` with nothing sent, as the level is written into the hub code itself), and `bed_leds_hex_set?value=<RRGGBB>` (the Bedroom Pi's `/api/bed/leds/color`). `/api/bedrm/pc/<command>`: `brpc` answers its state (see *PC power*), `brpcon` sends wake-on-LAN, `brpcoff` asks the PC to sleep (brpc's `/api/pc/sleep`, which puts its display in standby first). `brpc_dual` is the PC with its display, `state~level~display`: `1~152~1` awake with the display on, the level its brightness, `1~~0` awake with the display in standby, `1~~` awake with the display's state not known (brpc gives what it last knew when the display is slow, and the API waits only briefly, `DISPLAY_ANSWER_LIMIT`; the menu then leaves the Monitor row and the slider out rather than show a wrong state), `0~~` asleep, `waking` / `sleeping` while it changes; `brpc_dualon` wakes a sleeping PC (whose `display-wake.service` turns the display on) or turns on the display of one awake, `brpc_dualoff` is `brpcoff`, `brpc_displayon` turns the display on and `brpc_displayoff` puts it in standby, the PC staying awake (brpc's `/api/display/power/on` and `/off`), and `brpc_dual_set?value=<n>` sets the display's brightness alone, turning it neither on nor off, the page's level range scaled to the display's, so the bottom level is the display's lowest brightness. `/api/bedrm/amp/<command>` passes the page's amp commands to the Bedroom Pi's own routes (`AMP_ROUTES`): `ampstate`, `ampstateon` / `off` → `/api/amp/power…`, `ampon-coax` → `/api/amp/power/on-coaxial` (on at the coaxial input), `inputstate`, `opt-a`, `opt-b`, `coaxial`, `aux` → `/api/amp/input…`, `volstate`, `volup`, `voldwn`, `volmute` → `/api/amp/volume…`. An unknown command answers `brXmit: invalid command`. The room status reads the ambient lights' state with the same one request the Ambient menu uses (`readLightsState()`) and adds it with `addLeds()`: on while an effect runs or any LED is lit, with `change` `paused` while lit with none running. It reads the Bedroom Pi's `/api/relax/status` (`1~<sound>` playing, `0` stopped, `starting~<sound>` while a play is under way) as the device `relax`, added with `addPlayer()`, which gives it a `change` (`starting`, counted as off, otherwise null). A relax route drops the shared room statuses when it is asked and again once the Pi has answered.

**Relax sounds.** The Bedroom Pi's node API (`brpi/config/custom.js`) plays them itself, with no script or service between: `/api/relax/play?sound=<sound>` reads the length of the sound's file with `ffprobe` (`/mnt/smb/Media/Sounds/Relaxation/<Sound>.mp3` on the files server's Media share, the sound's name with a capital first letter; a name may hold lower-case letters, digits and dashes), switches the amp to its coaxial input (or on at it), stops the sound playing and starts `mpv` looping the file, each pass fading in as it starts and out as it ends. It answers `OK` once the player has run for a moment, or why the sound does not play (no readable file, with the amp left alone; a player that stopped at once, with what it printed). `/api/relax/stop` stops the player and puts the amp back on its first optical input; with nothing playing it changes nothing. Turning the amp off, or picking any input but coaxial, also stops the sound. While a sound plays the API also asks the amp for its power status every few minutes (`RELAX_AMP_CHECK_MS`, `checkRelaxAmp()`): an amp that says it is off (turned off at its own button or remote) has the sound stopped, with no command sent to the amp, and one that is on or does not give its status changes nothing. The player is the playing sound only while its process runs, so `/api/relax/status` never says playing for a player that has gone (one that stops on its own is logged), and as `mpv` is a child of the API it stops with it, so a restart of the API leaves nothing playing. Plays and stops run one at a time, in the order asked for, and from a play being asked for until it has ended the status says `starting~<sound>`, by the play asked for last, unless a stop is asked for after it; a stop with nothing to stop changes nothing.

**Bathroom (`bathrm.js`).** See *Bathroom light*.

## Shared utilities and components

Each feature bigger than a room button is its own module; a helper two modules need lives in one of the shared helper modules of `core/` (see *The shared helpers*).

| Module | Main export | Role |
| --- | --- | --- |
| `dropdowns.js` | functions | Opening and closing the dropdowns (`openDropdown`, `removeDropdowns`), the menu request tokens, `drawMenu`, which draws a menu's rows and takes them down again, and `setPageMenuCloser`, by which `topnav.js` hands in what closes the page's other menus; and one row of a menu built from its row object (`createListItem`, `ROW_BUILDERS`), by its kind: `item`, `slider` or `toggle`, with the playing and starting indicators, `PLAYING_INDICATOR` and `STARTING_INDICATOR`; the sliders' pace is `SLIDER_MS` (`opts.js`) |
| `devicemenus.js` | functions | `openDeviceMenu`, the power and input menus built on it (`showPowerMenu`, `powerButtonTemplate`, `powerListeners`, `showInputMenu`, `inputMenuRows`), and the Error and Offline rows (`menuErrorRow`, `menuOfflineRow`) |
| `volctrl.js` | functions | The amp rooms' volume buttons, subwoofer mode, volume popup |
| `server.js` · `lanscan.js` · `upload.js` | functions · `Uploader` | Server options window and its panels |
| `backup.js` · `vms.js` · `disks.js` · `ups.js` · `pvestatus.js` | `open…` / `close…` | Server windows |
| `pixels.js` | `pixelsGroupTemplate`, `setPixelsPage`, `loadColorPrompt`, `showPixelsControlMenu`, `showLedEffectMenu`, `sendLeds`, `PixelsStateManager`, `PIXELS_STATUS_SCOPE`, `PIXELS_STATUS_IDS`, `openPixelsWindow`, `closePixelsWindow` | Everything of the Pixels group but the colour prompt itself and the text scroller, in parts. The group: its template, its buttons' listeners and what the page hands them (`setPixelsPage`). The Controls and Effects menus: the Effects menu is handed the text scroller as it opens, the Controls menu is told whether the page has the Pixels window (`offerPixelsWindow`, false on a LED Pi's page, which leaves More... off), and what they send to the LED hosts (`sendLeds`) the text scroller uses too. The Pixels buttons' status icons, from `/api/leds/hosts/status` (see *Pixels*). The Pixels window, every LED host with its own sliders |
| `apt.js` | `aptGroupTemplate`, `cameraPopupTemplate`, `setAptRooms`, `onRoomStatusHvac`, `loadHvac`, `loadLists`, `loadCamera` | The APT group: its buttons, scenes and HVAC button, and what opens the thermostat, camera, Server and lists windows (see *APT*) |
| `hvac.js` · `about.js` | functions | Feature windows |
| `txtscroll.js` | `textScrollTemplate`, `openTextScroll` | The LED text scroller window, its menus and its settings (colour, font, speed) |
| `wifistatus.js` · `wifisel.js` | `WiFiNavIcon` · functions | Pi network icon and Wi-Fi selector; share `readWiFiStatus`, `parseWifiLine` |
| `topnav.js` | `topNavTemplate`, `navDropdownsTemplate`, `setTopNavPage`, `startTopNav`, `loadBookmarks`, `loadWiFiSelector` | The top bar: its template and menus' containers, its buttons, the room selector's menu and picks, and what opens the bookmarks menu and the Wi-Fi selector (see *Top bar*) |
| `mainmenu.js` | `MainMenu` | Main menus, theme colour, light theme (`THEME_LIGHT_LUMA`) |
| `rooms.js` | `roomGridTemplate`, `registerRoomGrid`, `RoomStateManager`, `ROOM_STATUS_SCOPE`, `roomCubeTemplate`, `RoomSwipe` | What the rooms share: a room's grid drawn and bound from its table of rows, with each row's status icons; the room's status read and its buttons' status icons; and the top bar's room selector |
| `status.js` | `StatusRefresher`, `reportStatusPick`, `setStatusPickHandler` | A status kept current on its buttons' status icons, which the room's and the Pixels' extend: its one request at the refresh interval, the quick reads after a pick, the retries, the painting of its scope's icons, the failure reports and the idle state (see *Device status icons*); and the report of a pick that has a status read again soon, to the handler the page set |
| `leds.js` | `ledState`, `ledsAreOn`, `ledEffectMark`, `ledsShowColor`, `LED_STATE_UNKNOWN`, `ledHostRows`, `ledHostReadings`, `ledStatesTogether`, `ledStateInSync`, `ledPowerRows`, `ledEffectIndicator` | Everything the LEDs' menus and status icons share. Reads an LED state (`lit~level~shown~running`) and says what it earns: an effect playing or paused, a colour shown. `LED_STATE_UNKNOWN` is the state a menu is drawn from when the LEDs' own cannot be read (Off and Pause offered, no row marked, no slider). For the Pixels, several sets of LEDs read with one request (`LED_HOSTS_ROUTE`), it reads the hosts' rows, says what the hosts do between them (lit while any is, running while any is) and whether they are in sync. It also holds the rows every LED menu shares, drawn from that state: the Off and Pause rows (`ledPowerRows`) and an effect row's indicator (`ledEffectIndicator`). Shared by the bedroom's Ambient menu, the Pixels' menus and the Pixels buttons' status icons |
| `colorprompt.js` | `ColorPrompt` | Colour picker (map, hue slider, swatches); `openColorPrompt()` for a device (its colours sent in the order picked, one on its way at a time, through `newestLevelSender()`; its `onColorSent`, when given, called as each colour is sent), `showColorPrompt()` for other callers (palette `DEVICE_COLORS` or the caller's). A colour picked is named in the title for a few seconds (`COLOR_PICKED_MESSAGE_MS`), by its palette name or its hex (the digits in Monaco), then the title comes back |
| `switch.js` | `ToggleSwitch` | Draggable on / off switch |
| `stars.js` | `AnimatedBackground` | Star field drawn once into two PNG tiles, laid in rows that start at random so no pattern shows, with a few stars twinkling as compositor opacity animations, so no per-frame work and no canvas left on the page; the main menu's stars slider (a `slider` row with `onLevel`, `localStorage` `stars-twinkle`, starting at its middle) runs two zones: to its middle the twinkle rate builds on a log scale (none at the bottom), with the stars growing and varying more in size; past the middle the twinkling and the still field fade away and give way to stars streaming outward from the centre, screensaver-style, as compositor transform flights, faster towards the top. Each star keeps one animation for life, played again for every run, and a flying star its size and tint; the twinkling and the flying stars have a layer each, rendered only while one of its stars is mid-run. Every run is timed to end on a shared beat (`LAUNCH_BEAT_MS`), a flight resting unseen at its start point for part of a beat first and a twinkle's wait moving by part of one, so the page wakes for the stars a few times a second instead of on every frame. The stars run on through the activity timeout |
| `weather.js` · `bookmarks.js` · `camera.js` | `WeatherWidget` · `Bookmarks` · `CameraView` | Top bar weather; bookmarks with an edit lock; doorway stream played a little behind the newest frame, on a cushion of video |
| `lists.js` · `encrypt.js` | `Lists`, `ListStore` · `FileCrypt` | Lists window with per-list encryption. PBKDF2 (its rounds stored with each list's verifier, `CRYPT_ITERATIONS` for a new password) yields an AES-256-GCM key kept only in the tab, plus a verifier stored as `V1\|SALT\|ITERATIONS\|CHECK`; the key is never stored or sent |
| `loadgauge.js` | `LoadGauge`, `loadGaugeTemplate` | The Server windows' shared loading gauge (see *Styling*) |
| `groups.js` | `groupLabelTemplate`, `groupHideListeners`, `hiddenGroupIconsTemplate`, `setGroupHidden`, `setGroupsForRoom` | The main grid's groups that can be hidden: a group's label with its title and hide icon, their presses, the hidden groups' icons in the top bar, the user's hides, which are kept, and the groups the rooms hide and show themselves, which are not (see *Hiding groups*) |
| `windows.js` | `installWindowStack`, `serverStatusWindow`, `windowActionsTemplate`, `closeServerWindow`, `readStatus`, `pausePolledWindow`, `resumePolledWindow`, `loadStates`, `toneClass`, `indicatorMark`, `indicatorMarkup`, `miniBarMarkup` | The window stack, and the window kit the VMs, UPS, Disks and Status windows share (`styles/windows.css`): the title / loading gauge / body / Close-Back-Refresh frame, its read-and-draw cycle and polling, the gauge's standard states, and the shared indicator and small bar. `windowActionsTemplate(prefix, refreshButton, onClose)` is the Close / Back / Refresh row by itself (ids `<prefix>__close`, `__back`, `__refresh`), which the backup wizard, a window with a frame of its own, draws too. The indicator's dot is `.win-ind` with `--ok`, `--warn`, `--fail` or `--off`, which the Disks window's rows use as well |
| `error.js` | `HttpError` and functions | Message popup and failure reports |
| `opts.js` | constants | Site options: names, switches, timings, theme defaults and the fixed menu lists (see *Overview*) |

**Window kit.** `serverStatusWindow(config)` (`windows.js`) opens a server window built as title, loading gauge, body and Close / Back / Refresh row, starts its first read, and answers the kit window, `{ config, win, body, gauge, status, reading, closed, offline, … }`, kept in `window.App` under the config's `appSlot`; while that slot is set, opening again answers the window already open. The window's own module describes it in the config and keeps its drawing to itself:

| Config property | What it is |
| --- | --- |
| `appSlot` | The `window.App` property holding the open window |
| `windowId` · `prefix` | The window element's id · the stem of its ids (`ups` gives `ups__body`, `ups__gauge`, `ups__close`, `ups__back`, `ups__refresh`) |
| `icon` · `title` | The title row's icon and text |
| `bodyMarkup` | The window's parts, drawn inside `.win-body`; with `bareBody` true they go in with no `.win-body` around them, for a window whose body must be the frame's own flex child (the Disks list) |
| `aboveGauge` | Optional markup between the title and the gauge |
| `loadStates` | The gauge's states (`loadStates()` builds the standard ones) |
| `gaugeParts(kitWin)` | Optional: the elements the gauge stands in for, the body alone when left out |
| `expectedMs` · `slowMs` · `keepSize` | Optional, passed on to `LoadGauge` (see *Styling*, *Loading gauge*); the kit has defaults for the first two |
| `read()` | Answers a promise of the status |
| `readWhat` | The gerund phrase of a failed read's report ("reading the UPS status") |
| `draw(kitWin)` | Draws `kitWin.status` (null when no read has landed) |
| `onButton(kitWin, button)` | Optional: presses of the window's own buttons |
| `onBack` · `backHandled(kitWin)` | Optional: what Back does after the window closes · a function that may take a Back press itself, answering true when it did (a tile open over the Status window) |
| `onOpen(kitWin)` · `onClose(kitWin)` | Optional extra setup, run before the gauge is made so `gaugeParts` may use what it stashed (the window's own fields may be added to `kitWin` here) · extra teardown |
| `onClosed()` | Optional: runs after the Close button alone dismissed the window |
| `gaugeFinish(kitWin)` · `gaugeAfterRead(kitWin)` | Optional: ends the gauge after a landed read in the window's own way (the Disks window fills in its count and fits its width) · replaces the kit's whole after-read gauge step |
| `pollMs` | Optional: makes the window a polled one. A read books the next one this long after it lands, a read asked for while one is under way follows it at once, and a failed read is reported only as the window goes offline, so a dead API is reported once. `pausePolledWindow(appSlot)` and `resumePolledWindow(appSlot)` stop and restart the polling with the activity timer |

A press of Refresh while a read is under way joins that read. `closeServerWindow(appSlot)` closes the window, and a read still under way then lands nowhere.

**Stars.** No canvas stays on the page, so nothing can come back blank after a lost GPU context, a hidden tab or a page the browser loaded ahead of time. A tile repeated as a grid shows as one: the eye picks a close pair of stars, or a bright one, out of every copy. So each tile (`BG_TILE_SIZES`, wide and low) is laid over the field in rows (`layFieldRows()`), a row being the tile repeated sideways from a random start of its own, picked once and kept (`rowStarts`): a star's copies in the rows above and below never line up with it, and its copies in its own row are a tile's width apart. The two tiles' rows differ in height, so their seams do not meet, and no two stars of one tile are closer than `BG_STAR_MIN_GAP`, in one copy or across two, so a tile holds no pair to recognise; a pair made by a star of each tile never comes again. A resize draws nothing, only laying as many rows as the field is high: the tiles are drawn again only when the pixel ratio changes. The stylesheet alone sizes the field, to the window's width and the screen's height with the browser's own bars away (`lvh`), so a phone's bars sliding in and out resize nothing. `stars.js` watches the field's own size with a `ResizeObserver`, not the window's resize event: as a phone is turned iOS sends that event while the page is still laid out at its old width, and none once `installViewportScale()` has set the new one (see *Page scale*), which left the stars sized to part of the page. While the field's size changes it has `FIELD_RESIZING_CLASS`, under which `stars.css` fades it out to the black page behind it, and once the size has stood still for `RESIZE_SETTLE_MS` the flying stars are stopped, measured on the new field (`fitToField()`) and launched again along their paths, unseen, and the field fades back in; the twinkling stars sit at percentages of the field and need nothing. A flying star never sets off smaller than its own dot (`WARP_START_SCALE`), as a dot shrunk under a pixel blinks while it moves across the pixel grid, which looked like twinkling. A launch allocates nothing, as every star fills its keyframes into one shared set that the engine copies (`WARP_KEYFRAMES`, `TW_KEYFRAME_SETS`, `LAUNCH_TIMING`). The shared beat exists because the end of a run wakes the page, which then looks over every running animation, so ends scattered through time would keep the page awake on every frame. The twinkling stars are counted by the field's area (`twinkleStarCount()`, one per `TW_STAR_AREA`, within `TW_LEAST_STARS` and `TW_MOST_STARS`), so a large window twinkles as much as a phone does, and a resize makes the ones missing or takes the ones over off the page (`fitTwinkleStars()`). In the twinkle zone a higher level shortens a star's wait by the whole speed factor but its twinkle only by the factor's square root, so more stars are lit at once instead of the same picture only playing faster, and below the written pace the flicker eases off (fewer and shallower swings), so a slow sky swells and fades gently. A twinkle still running when the slider crosses into the warp zone only finishes, and a twinkling star whose launch is refused there is started again by `restartWait()` once the slider is back; a flying star refused outside the warp zone is started again by `syncFlights()`. `pause()` stops every star (the slider's bottom) and `resume()` starts them again.

### The shared helpers

What every module shares is in five modules of `core/`, by what it is for, and the status icons are in `status.js` with the status that paints them.

| Module | Area | Exports |
| --- | --- | --- |
| `utils.js` | Timing | `sleep` |
| | Text | `fileRows` (a saved file's rows), `cleanString`, `boundedText`, `splitByDelimiter`, `replyFields` (a device answer's `~` fields, none for a failed request), `isNumeric`, `uptimeText`, `sizeText`, `fahrenheit`, `fahrenheitText`, `cpuShortName`, `indicator` (a menu row's on / off indicator type), the URL-safe base64 (`base64URLSafeEncodeText` for text, sent as its UTF-8 bytes, built on `base64URLSafeEncode`), `mapNumber` |
| | DOM | `html` tag, `makeElement`, `classDisplay`, `setDisplayById`, `GoToExtPage`, and for a window drawn again on every poll `setClassName` and `setText`, which write an element's class or text only when it differs |
| | Modules | `onDemandModule(importModule, what)` with `.loaded()`, `.preload()` and `.ifLoaded(functionName)`, which calls that function of the module only if it is in |
| | Colour | `hexToRgb`, `rgbToHex`, `hsvToRgb`, `rgbToHsv` |
| `api.js` | API | `apiURL(route, params)` (the only way to build an API address), `commandURL(route, command, value)` (`/api/<route>/<command>`, the value as `?value=`, or an object of query values), `sendCmd(route, command, value, options)` (parsed JSON, or null with the failure reported; `{ quiet: true }` logs only), `fetchAnswer(url)` (text, or throws `HttpError`), `readEventStream(url, signal, onEvent)` |
| | Pico | `picoRequestQueue(route)` (its send function takes a command, a value and `sendCmd`'s options), `isOfflineReply(reply)`, `picoReplyError(reply, xmitPrefix, offlineText)` with `PICO_REFUSED`, `PICO_NO_REPLY`, `PICO_CMD_ERROR`, `parsePicoNumber`, `readPicoLog` |
| | Throttles | `requestThrottle` (the last call always sent; with `flush()` and `cancel()`), `newestLevelSender` (a slider's levels sent in order, one at a time per command, a newer one replacing the one waiting; `drop()` forgets it) |
| | Promises in flight | `trackPromise`, `singleFlight`, `awaitQuiet` |
| `files.js` | Files | `fileURL`, `readFile` (the file's text as it was saved, null when it could not be read), `writeFile` (retried a couple of times, a longer pause each time, on a dropped connection or a gateway error while the API restarts), `sendFileBeacon`, `reportFileFailure(what)`; each file in `STORE_FOLDER` (`ram/store/`) unless given `LOCKS_FOLDER` (`ram/locks/`, the edit locks) |
| | Edit lock | `FileLock`: a lock file named as the data, in the RAM disk's `locks/` (`locks/lists.txt`), holding `OWNER_TOKEN\|TIMESTAMP`, kept alive by a heartbeat, which reads the lock before each stamp so it never stamps over another window's; `onLost()` fires when another window takes it, and `stillOwned()` checks again before a write when the lock was last checked longer ago than it lasts (a page that slept) |
| `buttons.js` | Buttons | `registerListeners`, `dispatchRegisteredListener`, `gridButtonTemplate`, `dropdownButtonTemplate` (both draw status icons from `statusIds`), `closeButtonTemplate` (keeps the newest `onClose` when redrawn), `spinnerIds` (the ids of a button's label and spinner), `textBoxTemplate`, `windowTitleTemplate`, `setWindowTitle` |
| | Windows and spinners | `promptWindow` (with `SNAPPED_WINDOW_CLASS`, `SETTINGS_WINDOW_CLASS` or `EVEN_WINDOW_CLASS`), `TRIMMED_TEXT_CLASS`, `onButtons`, `setSpinner`, `showSpinner` |
| `widgets.js` | Sliders and swatches | `makeIconSlider` and `addThumbIcon` (a wide slider whose thumb carries an icon, low or high by its level, and an off icon at the bottom when given one) with the thumbs' icons in `SLIDER_ICONS`, `followSliderLevels(slider, { throttle, whileDragged, onRelease })` (a slider that sends its level while it is dragged: each move goes to `whileDragged`, and letting go cancels the throttle's held move and hands the last level to `onRelease`, so the release always lands last; the menus' sliders, the Pixels window's and the thermostat's backlight are wired with it, each keeping its own way of sending), `swatchesTemplate`, `markSwatches` |
| | Search and drag | `searchRowElement`, `searchTerm`, `searchMatches`, `DragSort` |
| `status.js` | Status icons | `statusIconsTemplate(statusIds, statusKind)` (two ids make one split icon; a kind draws one icon its own way: `'playback'` as a play, `'leds'` as a play while an effect runs and the dot otherwise, `'marker'` as a dot only while on), `statusIconId`, `statusIcon`, the status scopes (`statusScopeAttribute(scope)` for a template, `statusScopeOf(element)`, `statusIconsIn(scope)`), `statusIconState(icon)`, `showStatusIcon(icon, 'on' \| 'off' \| 'error', reading)` (and `'starting'` for a player, `'paused'` for LEDs lit with no effect running, `'blank'` for a reading with nothing to show, which draws no dot; `reading`, optional, is the device's own answer, which a status gives for each device it paints), `statusIconReading(icon)` (that reading, or null for an icon shown with none, by which the Relax menu knows the sound playing), `idleStatusIcon`, and the status refresh after a pick: `statusRefresh` on a button template, `STATUS_NO_REFRESH_CLASS` on a row left out, `dropdownRefreshesStatus`, `buttonRefreshesStatus`, `rowSkipsStatusRefresh` |

**Button templates.** Both button templates take one config object. `gridButtonTemplate(config)`, a plain button (a grid button or one of a window's own): `buttonId`, and optionally `icon` (the icon's classes), `iconId`, `label`, `buttonClass`, `textId` and `spinnerId` together (the label and the spinner `setSpinner()` swaps it for, usually spread in as `...spinnerIds(name)`), `iconSpinner` (true: the spinner takes the icon's size), `statusIds` (the devices whose status icons the button shows), `statusKind` (how its one status icon is drawn when not as the dot: `'playback'`, `'leds'` or `'marker'`) and `statusRefresh` (true: its press has its status read again soon). `dropdownButtonTemplate(config)`, a grid button with its dropdown under it, takes the same and `menuId` (the dropdown's id), `menuClass` (`ind-button` unless given, or `dd-button`) and `menuContent` (rows the menu holds from the start); its `statusRefresh` is for a pick in its menu, which a button with status icons has without asking. A button with no `spinnerId` gets a label with no id. `closeButtonTemplate(config)` takes `buttonId`, `onClose` and optionally `buttonClass`.

**Search row.** `searchRowElement(options)` builds the search row the lists window and the bookmarks menu share (styled in `lists.css`) and answers its element. Its options: `tag` (the element the row is built from, a `div` unless given, an `a` in a menu), `id` and `boxId` (the row's and the box's ids), `rowClass` (a class on the row alone), `partClass` (a class on the row, its icon and its box, which a menu's row needs as `nohide`, or clearing a search would close the menu it is in), `maxLength` (the longest term the box takes), `value` (what the box opens with) and `onSearch`, called with the box's value on every change, clearing included. The row's icon is a magnifier while the box is empty and a cross that clears it otherwise; Escape clears the box, and Enter only puts a keyboard away, as the rows filter as typed.

### Errors

`error.js` imports only `opts.js`, so every module can use it.

| Export | Does |
| --- | --- |
| `showPopup(message, options)` | Top-of-page popup, shown for `POPUP_MESSAGE_MS`; for notices |
| `reportError(what, error)` | Logs and shows a caught failure as one of the two kinds below |
| `reportNotConnected(what, reason)` · `reportException(what, reason)` | One kind directly |
| `HttpError(status, body)` | Thrown for error answers |
| `logError(what, error)` | Console only |
| `installErrorHandlers()` | Reports uncaught errors and rejections; called once from `main.js` |

**Not connected** means no answer (fetch failure, offline device, a gateway error while the API is down, silent LED hosts). **Exception has occurred** covers everything else (error status, non-JSON answer, a thrown error). Both show for `POPUP_ERROR_MS`, longer than a notice, with what the page was doing (`what`, a gerund phrase such as "sending livingrm/lamp wl1_dual"), the error, the server's answer and where it was thrown, and log under `[Automate]`. The newest error replaces the one on screen. A status refresh (the room's, the Pixels') turns its status icons red and shows one popup for a run of failed reads. `drawMenu()` given no data only logs, as the request already reported why.

**Saved files** are pipe-delimited text, one row per line. Lists rows are `LIST_ID|LIST_NAME|ITEM_ID|ITEM_NAME|CHECK_STATE` in display order; names are printable ASCII without `|`, and line breaks in items are stored as `~`.

## Styling

One sheet per component under `styles/`. The `<link>` order in `index.html` matters, because several component rules beat a `main.css` rule only by coming after it:

1. `icons.min.css` (built at deploy), `main.css` (fonts, palette, buttons, `.text-box`, prompts, popups, spinners), `error.css`.
2. `dropdowns.css`, `livingrm.css`, `bedrm.css`, `bathrm.css`, `server.css`.
3. `groups.css` (the outlined groups and landscape layout).
4. The components: `stars`, `roomstate`, `roomswipe`, `weather`, `switch`, `upload`, `camera`, `colorprompt`, `pixelsctrl`, `hvac` (it resizes `.btn-group`, so after `groups.css`), `lanscan`, `wifisel`, `backup`, `loadgauge` (before the windows that use it), `vms`, `disks`, `ups`, `pvestatus` (after `ups.css`, whose classes it uses), `about`, `bookmarks`.
5. `lists.css` last: its drag-handle and search-row rules are shared with bookmarks.

On the host, `install.sh` combines them, in this order, into `styles/site.css`.

**Palette.** Everything derives from `--main-color` (the theme picker), mixed on `:root` into the rest of the palette. When the colour's brightness passes `THEME_LIGHT_LUMA`, the page takes `.theme-light` and button text turns black. The greys are named once on `:root` too, lightest to darkest: `--grey-text` (a caption or message beside white text), `--grey-sub` (a note under a value), `--grey-muted` (a muted detail), `--grey-off` (something off or missing, the off indicator's ring), `--grey-line` (a line between rows) and `--grey-track` (the empty part of a bar); a sheet uses these, never the colour written out.

**Window placement.** Prompt windows (`.prompt_win`) are centred horizontally and placed vertically within the space below the top bar, using `--prompt-clear-top`, `--prompt-space-height` and `--prompt-place` (the share of the free space left above the window, so a window sits above the middle): a window's top is the space's top plus that share of the space, lifted by the same share of the window's own height, so a short window stands part way down and one filling the space starts just under the bar. Both are rounded down to whole pixels, so a window filling the space starts on the bar's line rather than a pixel under it. A window taller than the space scrolls inside. A window placed by hand uses `top: var(--prompt-top)` and `transform: translate(-50%, var(--prompt-lift))`. Windows with sliders take `.prompt_win--snapped` (`SNAPPED_WINDOW_CLASS`) to sit on whole pixels, as a half-pixel offset draws a light line under a slider. `.settings_win` (`SETTINGS_WINDOW_CLASS`) is the settings layout, one fixed width for every settings window, with `.settings-box`, `.settings-box__head` and `.settings-actions`. A window whose height changes re-centres itself.

**Window stack.** No window or floating menu sets its own z-index. The stack in `windows.js` watches the page with one `MutationObserver` and numbers whatever is shown from `--stack-base-z` in the order shown, renumbering from the base each time. Windows are `.prompt_win`, `.popup-win` and `#color-popup`; menus are any `.dd-content` outside a window. Message and volume popups (`.popup-alert`) sit above everything at `--popup-z`. While a window is shown, `<body>` has `window-active` and `groups.css` dims the main grid to `--main-dim`.

**Window titles.** Every window title is drawn by `windowTitleTemplate({ icon, text, titleId, titleClass, trailing })` and changed with `setWindowTitle(element, text, icon)`, using the icon of the button that opens the window. The window's top padding is `--window-title-top`, and `--window-title-gap` separates the title from the content. The title's icon and text are sized by `--window-title-size` (all three in `main.css`), apart from the main grid's title bars, which have `--group-title-size`; the thermostat window's panel labels take the window titles' size too. The lists window's title (`.list__title`) is the one exception. `.prompt_win--even` (`EVEN_WINDOW_CLASS`) spaces a small column window evenly by `--window-even-gap`; a text line in it takes `.text-trim` (`TRIMMED_TEXT_CLASS`). Besides `icon`, `text`, `titleId`, `titleClass` and `trailing` (markup after the text), `windowTitleTemplate()` takes `iconId`, an id for the title's icon, which also draws an icon element with no classes yet for a title whose icon is set later. `setWindowTitle()` writes the text as plain text, and adds the icon to a title drawn without one.

**Window measures.** What the windows share is named once on `:root` (`main.css`): `--window-gap` (every space in a window: its edge to its parts, and the parts to each other), `--window-text-size` (the least any text in a window has), `--server-window-width` (the VMs, UPS and Status windows, the backup wizard and the loading gauge's window, so a window's first read changes no width) and `--button-wall` (how far a button's face sits up and left of its place, which the thermostat, Server options, upload and Wi-Fi selector sheets take directly). A sheet's own variable for one of these (`--win-gap`, `--bkp-gap`, `--disks-text-size`, `--load-gauge-window-width`) takes the root one, so the value changes in one place.

**Window buttons.** A prompt window's own buttons take their height from `--window-button-height`; only the bookmark edit window's and the Bed Adjustment window's Close (the size of its Up and Down) are exempt. Every Close or Cancel that dismisses a window is `closeButtonTemplate()`. A Cancel that stops a running job (upload, backup) is a normal button.

**Progress bar.** `.progress_grid` holding `.bar_progress` (`main.css`), its width the percent and its colour `--bar-color`. It is hidden until a window shows it; each window sets the bar's size. Used by upload, the volume popup, the backup gauge and the loading gauge.

**Loading gauge.** The VMs, UPS, Disks and Status windows show `LoadGauge` (`loadGaugeTemplate(gaugeId)`) alone until their first read lands, at `--load-gauge-window-width`; the Server window's Archive dialog shows it throughout, with no parts to give way to. A window given a fixed size passes `keepSize`, and the gauge is centred in it instead. The window drives it with `start()`, `step(state, percent, fill)` (a job's step, for the Archive), `show(state)`, `finish(state, fill, onShown)` and `destroy()`. While waiting, the bar eases towards nearly full, paced by `expectedMs` (how long the window's read usually takes), and switches to the `slow` state after `slowMs`. Each window defines its states in `LOAD_STATES` (an icon, a word, a line and a tone; `failed` turns the bar red, `warn` yellow).

**Button spinners.** A button waiting on a read swaps its label for `.btn-spinner` (`setSpinner()` / `showSpinner()`, its template given `...spinnerIds(name)`); with `iconSpinner: true` it takes the icon's size and colour. Icons never spin with `fa-spin` while waiting.

**Groups.** Button size is set only on `.button`; groups size themselves around their buttons, and `groups.css` exposes the group spacing as variables. A hideable group's label and its hidden state are there too (`.btn-group-label--hideable`, `.btn-group--hidden`, see *Hiding groups*).

CSS rules (`calc()`, `:hover`, translucency, the palette, z-index, `backdrop-filter`) are in `../CODESTYLE.md`.

## Testing the site

The repo holds no built icons, so a page served from `html/` shows them blank. To test in the built-in browser with a mocked API, first build the icons into a scratch folder, never into the repo:

```bash
python3 -m venv /tmp/fa && /tmp/fa/bin/pip install fonttools brotli
/tmp/fa/bin/python www/fontawesome/build-icons.py --out <scratchpad>/icons
```

The test server then answers `styles/icons.min.css` and `fonts/fa-*.woff2` from `<scratchpad>/icons/` and everything else from `html/`. Rebuild after a page names a new icon (`--check` with the same `--out` says whether that is needed).

## Deployment and conventions

`../login.sh` copies the site and API to the host. Before every deploy of the site (`automate` and every Pi) it brings the icon cache on `mgmt` (`/tmp/proos-fontcache`) up to date with `build-icons.py --check` / `--out`, and adds the cached sheet and fonts to the copy it sends. A failed build sends the older cached build, or blank icons if there is none, with a warning. So naming a new icon in a page needs no build step of its own.

On the host, `installer.sh` copies the staged site into `/var/www/html` (leaving `ram/` alone), and runs `install.sh`, which installs the API and minifies the site: yui-compressor for `styles/*.css`, and `uglifyjs --compress --mangle` (local names only) for `main.js` and the modules in `core/` and `apps/`, except `core/opts.js`. Unchanged files are served from a cache under `/opt/www-mincache`, and a change to `JS_MIN_OPTIONS` drops the cache. A changed file's stored output is dropped before the file is compressed, so a deploy stopped part way has the next one compress it again rather than serve the output of the source before. lighttpd sends the page, `.js` and `.css` to be revalidated on every load: one stale cached ES module can fail to link against new ones and leave the page black. The icon fonts (`fonts/fa-*.woff2`) go out the same way, as each deploy builds them again with only the icons the site names, and a browser holding the last build would show a new icon blank. Both configs (`../automate/config/lighttpd.conf`, and the Pis' `../rpi/config/lighttpd.conf`) send the page, scripts and stylesheets compressed (`deflate.mimetypes`). Every module the page imports as it loads has a `modulepreload` link in `index.html`, so a module added to those imports needs one too.

Where new work goes (code style, including buttons, listeners and helpers, is in `../CODESTYLE.md`):

- A room's template, listeners, menus and windows live in its own module, in `apps/`, and sheet. A new room button is a row in the room's device table (`core/rooms.js`); its status icon is the row's `status`, naming a device id of the room's status in `nodeapi/<room>.js` (see *Device status icons*), drawn as a play with `statusKind: 'playback'` (a player) or `'leds'` (LEDs that play effects), and a row with no status that changes a device takes `refresh: true`, so the status is read again soon after its pick. A status of another kind kept on buttons extends `StatusRefresher` (see *Device status icons*, *A new status*), and anything that reads an LED state goes through `leds.js`; a menu for LEDs writes its Off and Pause rows with `ledPowerRows()` and marks its effects with `ledEffectIndicator()` (both in `leds.js` too), so every LED menu changes in one place. Code two rooms share goes in `core/` (the grid and the status in `rooms.js`, volume in `volctrl.js`), a helper any module may need in the shared helper module of its kind (`utils.js`, `api.js`, `files.js`, `buttons.js`, `widgets.js`), a menu two features share in `devicemenus.js`, and a new kind of menu row in `dropdowns.js`; a menu of one feature stays in that feature's module, with what it sends. A new room exports its config and is added to `ROOM_CONFIGS`.
- A self-contained feature is its own module in `apps/` with its own sheet, loaded on demand if it only opens on a press. A component two features share goes in `core/`. A new module folder also needs naming in `install.sh` (the minifier) and in `MODULE_DIR_NAMES` in `fontawesome/build-icons.py`, or its modules are served unminified and their icons are not built.
- A group of the main grid that can be hidden draws its label with `groupLabelTemplate()` and registers `groupHideListeners()` (`core/groups.js`); one the rooms hide themselves has a row in `GROUP_HIDDEN_ROOMS` in `main.js`, naming the rooms it is hidden in (see *Hiding groups*).
- A timing or default of a shared component that is tuned by hand goes in `core/opts.js`, named for what it belongs to (`POPUP_ERROR_MS`, `ROOM_REST_MS`); a class name, an id or any other value tied to a stylesheet or the API stays in its module.
- Every mock-up of the site (a window's design options, a reference board) goes in `mockups/` as one self-contained HTML file, never in `html/` (which is deployed) or elsewhere in the repo.
- State files are read and written through the site's file API, never a separate store.
- Failures are reported through `error.js` (`reportError` around a request, `reportFileFailure` after a failed `readFile` / `writeFile`); `showPopup` is for notices.
- A new API command is an entry in a room's code table (a new device, a `registerDeviceRoute()` in its room's module), or a `GET` route of its own added with `registerCommandRoute()`, from the module that serves it. Values go as query values (`?value=`), never in the command's name, and free text as URL-safe base64.
- A helper two API modules need goes in `nodeapi/utilities.js`, which requires no other API module; what works through the host's RAM disk stays in `ramdisk.js`, and the device calls and the room status in `nodeapi/rooms.js`. A new row of a host status file is a reader in its module's `STATUS_ROW_READERS`.
- A new server command needs a case in the host's `apicmds.sh`, a row in its `file-monitor.sh` `outputRoutes` (a command with none is not run) and a button or window in `html/apps/server.js` that runs it.
- Pico firmware answers `http://<host>:<port>/api?<cmd>,,<value>~` (the port is `PICO_PORT` in `nodeapi/rooms.js`), errors as text under HTTP 200.
