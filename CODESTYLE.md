## Code style

These are the code style rules for everything in ProOS. Project structure (where files and features go) is described in [`README.md`](README.md).

### General

- Use descriptive names: camelCase for variables and functions, UPPERCASE for constants. In shell/bash only, function names are UPPERCASE as well.
- Do not write inline expressions and do not simplify expressions; prefer the more verbose form.
- Break mathematical operations down into clearly named intermediate variables, so each step is readable and explainable.
- Consolidate similar code into common functions to reduce duplication. Follow DRY (Don't Repeat Yourself) and SOLID principles where that is possible without changing functionality.
- Add only the code a feature needs, leave existing features as they are, and reuse the project's existing helpers rather than writing new ones.
- Detect and fix any race conditions or memory management issues.
- Test that the code behaves the same before and after a modification.

### Comments

- Give every function a comment describing what it does and how to use it, with a short data example where it helps.
- Add why only when the reason is not obvious from the code.
- Keep comments concise, and keep them describing what the code currently does.
- In the Automate website (`www/`) a comment is at most two sentences: a function's, a constant's, a CSS rule's, or one inside a function, with one example line under it where that helps. A file's header is at most five sentences. A run of clauses joined by colons or brackets is not one sentence.
- What a comment that short cannot hold goes in the doc (`www/CLAUDE.md`, or `README.md` for the host's side), and the comment ends by naming the section: `See www/CLAUDE.md, *Device status icons*.`

### Documentation

- A doc (`README.md`, `www/CLAUDE.md`, a firmware's reference) says what a thing does, how it connects to the rest and why it is built that way. It does not restate a value the code holds: a timing, a limit, a range, a size, a default, a count, a colour, a port. Name the constant and where it is (`STATUS_RETRY_DELAY` in `core/opts.js`), or say it in words ("a short wait"), so tuning the code leaves the doc true.
- What stays written out is what the two sides of an interface must agree on: route and command names, the fields of a reply or a status file, and, in a firmware's own reference, its command numbers. So do a board's wiring and the one list of hosts and addresses in `README.md`.
- A value's unit and what it is for go in a comment beside the constant, the one place it is written.

### Shell scripts

- Bash, with `## Comment` section headers.
- Install files one at a time: copy, then `chmod` / `chown` each installed file.
- Installers must be re-runnable: guard one-time steps with a marker file (`/etc/rpi-conf.done`, `/etc/iommu.enabled`, `/etc/zfsautosnap.enabled`), and install packages with `apt-get install --no-upgrade --ignore-missing`.
- Older scripts still use ALL_CAPS variables; convert them to camelCase when a script is reworked.

### JavaScript (Automate website)

- Write an object that is a row of an array with one property per line, the braces on lines of their own, and an object inside it the same way; only an object with a single property (`{ kind: 'sep' }`) stays on one line.
- Draw a grid's or a window's buttons with `gridButtonTemplate()` and `dropdownButtonTemplate()` rather than writing the `<button>` markup out.
- A group of the main grid that can be hidden draws its label with `groupLabelTemplate()` and takes its presses from `groupHideListeners()` (`groups.js`), and is hidden from code with `setGroupHidden()`, or by the rooms through a row of its own in `GROUP_HIDDEN_ROOMS` (`main.js`), rather than a hide of its own.
- Draw a window's title with `windowTitleTemplate()` (`buttons.js`), the icon of the button that opens the window before its text, and change it with `setWindowTitle()`; give the window `--window-title-top` as its top padding, so the title sits where every window's does.
- Give a server window that waits on its first read (VMs, UPS, Disks, Status) the shared loading gauge, `LoadGauge` and `loadGaugeTemplate()` (`loadgauge.js`), rather than a gauge of its own.
- Draw a prompt window's text box with `textBoxTemplate()`; any other text box takes the `.text-box` class from `main.css`, so every box has the one look.
- Give every button an id; handlers pick a button by its id, not its place in the window.
- Show a device's state on its button with a status icon: name the device's id from the room's status on the button's grid row (`status:`, `core/rooms.js`), or give a button template `statusIds`, and paint it with `showStatusIcon()` / `idleStatusIcon()` (`status.js`) rather than drawing an indicator of your own. A button with no status icon that changes a device takes `statusRefresh: true` on its template (`refresh: true` on a grid row), so its status is read again soon after its pick, and a menu row that turns nothing on or off takes `STATUS_NO_REFRESH_CLASS`. A status kept current on buttons extends `StatusRefresher` (`status.js`) with a status scope of its own (`statusScopeAttribute()`), as the room's and the Pixels' do, rather than a refresh loop of its own, and an LED state (`lit~level~shown~running`) is read with `leds.js`. A menu for LEDs (the bedroom's Ambient, the Pixels' Controls and Effects) writes its Off and Pause rows with `ledPowerRows()` and marks its effects with `ledEffectIndicator()` (`leds.js` too), so every LED menu changes in one place.
- Write a drawn menu's rows as row objects of the three kinds in `dropdowns.js` (`item`, `slider`, `toggle`), in the module of the feature the menu belongs to, with what a pick does as the row's `send` or `onPick`, rather than adding a kind for one menu. A menu that opens something of the page's takes it as a parameter (`showLedEffectMenu({ openTextScroll })`), not through a hook.
- A Back (`fad fa-arrow-left`) button is icon only, with no label.
- Draw every Close or Cancel button that dismisses a window or dialog with `closeButtonTemplate({ buttonId, onClose, buttonClass })` (`buttons.js`): an icon-only ✕ (`fas fa-times`) whose press calls `onClose`. Give its action to `onClose`, not to the window's own button handler. A Cancel that stops a running job (the upload's, the backup's) is not one: it keeps its own icon.
- Register a template's buttons with `registerListeners()` directly under the template.
- Reuse the site's own helpers: `sendCmd`, `openDeviceMenu`, `drawMenu`, `promptWindow`, `onButtons`, `readFile` / `writeFile`, and `reportError` / `showPopup` from `error.js` for failures and notices. Build every API address with `apiURL()` (or `commandURL()` for a command), read a JSON-lines stream with `readEventStream()`, draw a row of colour swatches with `swatchesTemplate()` / `markSwatches()`, and a slider with an icon on its thumb with `makeIconSlider()` (`addThumbIcon()` for a slider already drawn): the bulbs (`SLIDER_ICONS.brightness`) on every brightness slider.
- Wire a slider that sends its level while it is dragged with `followSliderLevels()` (`widgets.js`), so letting go always sends last, and draw a server window's Close / Back / Refresh row with `windowActionsTemplate()` (`windows.js`).
- Close or pause a window whose module is loaded on demand from outside with the loader's `.ifLoaded('<function>')`, rather than a `.loaded()` check written out.
- A window drawn again on every poll (VMs, the backup wizard) writes an element's class or text with `setClassName()` / `setText()` (`utils.js`), which leave an unchanged element alone, so a poll that brings nothing new restyles nothing.

### CSS (Automate website)

- A prompt window's own buttons take their height from `--window-button-height` (`main.css`), never a height of their own; only the bookmark edit window's and the Bed Adjustment window's Close (the size of its Up and Down) are exempt.
- No `+` inside `calc()`: yui-compressor strips the spaces around it. Write sums as `a - -1 * b`.
- Wrap every `:hover` rule in `@media (hover: hover) and (pointer: fine)`, or iOS keeps the last tapped row lit.
- Put translucency in the background colour, not `opacity`, on menus; iOS Safari repaints opacity layers poorly.
- The palette lives once on `:root`, never on `*`. A grey is one of the `:root` greys (`--grey-text`, `--grey-sub`, `--grey-muted`, `--grey-off`, `--grey-line`, `--grey-track`), never written out, and a window's gap, text size, width and button wall come from `--window-gap`, `--window-text-size`, `--server-window-width` and `--button-wall`.
- An indicator dot in a window is `.win-ind` (`windows.css`) with its state's class, not a copy of its rules.
- No z-index on a window or a floating menu: the window stack (`windows.js`) layers them in the order they are shown. A new window takes `.prompt_win` (or is drawn by `promptWindow()`) and is shown and hidden on its own element. Small z-indexes inside one component are fine.
- No `backdrop-filter`, and no `transition: all`, on anything drawn many times: with the stars moving behind it, each blurred element is blurred again on every frame.
