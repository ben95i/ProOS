# BathroomLight API Command Reference

Nov 15, 2026 · @Ben

The Pico W light takes one command per HTTP request on port 4000 and replies with plain text. New in this version: a second LED. **LED0** is the dimmable PWM light on GP19; **LED1** is an on/off light on GP18 (physical pin 24). Each LED has its own light mode and its own trigger distance, so LED0 can light the room from a few feet away while LED1 only comes on when someone is right at the sensor, and one off delay serves both. LED0 keeps its command numbers; the nearest-distance setting (command 4) is gone, as detection now always starts right at the sensor.

## Request format

Every request is an HTTP GET whose URL carries one command framed as `?<command>,<unused>,<value>~`.

- The node API's `callPico(target, arg1, arg2)` sends `http://<target>:4000/api?<arg1>,,<arg2>~` and strips the newlines from the reply. The firmware ignores the path and the middle field, so `/api?13,,2~` and `/?13,0,2~` do the same thing; this sheet uses the short form.
- Leaving out `arg2` sends an empty value, which counts as 0: `callPico('BathroomLight', 8)` reads all settings, but `callPico('BathroomLight', 2)` fades LED0 off.
- Multi-line replies (commands 9 and 10) come back from `callPico()` with their lines run together, so read those with curl, a browser or `callPicoText()`.
- Each field is a whole number of a few digits (`COMMAND_FIELD_MAX_DIGITS` in `http.cpp`); extra digits are cut off. A negative value is read as a very large number: settings reject it with 400 ERR and command 3 treats it as 0.
- Quote the URL in the shell, because zsh and bash can treat `?` as a wildcard. One client is served at a time; a client that stops sending for longer than the server waits (`HTTP_CLIENT_TIMEOUT_MS` in `http.cpp`) is dropped without a reply.

| Status and body | When |
| --- | --- |
| 200 OK + a number or text | The command ran; the body is its result |
| 200 OK + `0` | Unknown command number (such as 4 or 11), or an unknown light action for command 2 |
| 400 Bad Request + `ERR` | No complete `?…~` frame, fewer than 2 commas, an unknown action for command 14 or 18, or a value outside the allowed range; nothing changes |
| No reply | The request headers didn't arrive before the server stopped waiting for the client |

## Zones: how each LED reacts to the sensor

At its report period (`RADAR_REPORT_PERIOD` in `radar.cpp`) the C4002 reports an overall state (none, static presence or motion) and two targets it tracks side by side: the strongest **motion target** and the strongest **presence target**, each with a distance and an energy (0 when there is none). It reports the motion target even while its overall state reads static presence, as when someone stands still at the sink and moves a hand. Each LED's **zone** reaches from the sensor out to the LED's trigger distance, and is occupied from motion inside it until nothing has been detected within the hold distance for the off delay.

- **Arriving:** the motion target inside a zone occupies it, whatever the overall state says, so a hand moved near the sensor counts while someone is standing in the room. With LED0's trigger distance the longer of the two, walking into the room occupies LED0's zone only; stepping up to the sink occupies LED1's zone too, as anything inside LED1's zone is also inside LED0's.
- **Staying:** an occupied zone stays occupied while the motion target or the presence target (sitting or standing still) is within the **hold distance**, the farther of the two trigger distances, the same for both LEDs. Anyone there keeps every light that is on lit, whichever light they first turned on. This presence hold is always on; it was a setting (command 6) and is no longer adjustable.

  Still presence never occupies an empty zone: turning a light on always takes motion within its own distance.
- **Leaving:** a zone goes vacant once nothing has been detected within the hold distance for the off delay, which is one setting for both LEDs. Stepping back from the sink keeps LED1 on until you are beyond LED0's distance, and then both LEDs count the same off delay from the same last detection, so the ones that are on turn off together. Leaving the sensor's view altogether adds the sensor's own hold (`RADAR_DISAPPEAR_DELAY_S` in `radar.cpp`), because it keeps reporting the target that long. An off command in motion activated mode empties the LED's zone at once (see *On and off commands by mode*), and so does a change of the LED's light mode (see *Light modes*).

In short, checked for each LED on every report:

```text
arrive:  zone empty    and motion target within the LED's trigger distance     -> occupied
hold:    zone occupied and motion or presence target within the farther trigger distance -> off delay restarts
leave:   zone occupied and nothing held it for the off delay                   -> vacant (motion activated: LED off)
off:     motion activated, zone occupied, and an off command (?2,0,0~ ?14,0,0~ ?18,0,0~) -> vacant at once
mode:    zone occupied and the LED's light mode changed (?13,0,N~ ?17,0,N~)          -> vacant at once
```
- **Sensor range:** the sensor is told to detect from right at the sensor (`RADAR_RANGE_CLOSEST_CM` in `radar.h`) out to the farther of the two trigger distances, so movement beyond both zones, such as someone passing the doorway, is ignored. It is sent again when a change moves the farther distance.
- **Nobody reported:** while the overall state is none, the targets are ignored, even if their fields still hold old values.
- **Right at the sensor:** a target at a distance of 0 is real while its energy is above 0, and counts for every zone.
- **Unreadable report:** a report whose layout the firmware doesn't recognise (the status page then says `unknown report layout`) falls back to the overall state, placed at the edge of the sensor's range, so it can only reach the LED with the farthest trigger distance.
- **Resolution:** the firmware sets the sensor to its finer distance gates at boot (`RADAR_RESOLUTION` in `radar.cpp`), so it places targets to within about a gate. In its default, coarser gates it can't place anything closer than about one of those, so a short trigger distance never fires. The finer gates reach less far, which is also why trigger distances stop where they do (`RADAR_RANGE_LIMIT_CM` in `settings.cpp`).
- Zones are tracked in every light mode, so the status page always shows them.

## Light modes

Each LED has its own mode, saved to EEPROM, so each comes back in the same mode after a power cut. Each LED's default mode is `LIGHT_MODE_DEFAULT` in `settings.cpp`.

| Mode | LED0 / LED1 set with | What the LED does | Its zone | Commands that can't override it |
| --- | --- | --- | --- | --- |
| 0 · always off | `?13,0,0~` / `?17,0,0~` | Turns off (LED0 fades at its fade time) and stays off | Still tracked; never switches the LED | On commands and set level never turn it on; a new LED0 level is kept for later |
| 1 · motion activated | `?13,0,1~` / `?17,0,1~` | Turns on when someone arrives in its zone, off after the off delay | Switches the LED | While its zone is empty and the LED is off, on commands are ignored and set level only keeps the level |
| 2 · always on | `?13,0,2~` / `?17,0,2~` | Turns on (LED0 fades in to its on level at its fade time) and stays on | Still tracked; never switches the LED | `?3,0,0~` is ignored; set level still changes LED0's brightness. An off command switches the LED to always off (see *On and off commands by mode*) |

- On switching, the LED's zone is emptied, ending the off delay countdown for it, and the LED goes straight to what the new mode calls for. So switching to motion activated turns it off, and the next motion within its trigger distance turns it on again (on the sensor's next report for someone already moving there; someone standing still stays in the dark until they move).
- Sending the mode that is already active changes nothing.
- The **on level** is the brightness LED0 comes on at, by motion or in always on mode. It is the last non-zero level sent with command 3, saved to EEPROM with the other settings (after the save interval, see *Settings*), so it survives a power cut; its default is `LED0_ON_LEVEL_DEFAULT` in `settings.cpp`. LED1 has no level.

## Commands

Every command, in short form; anything not listed replies 0. The on and off commands depend on the LED's mode, detailed in the next section, and the range each setting accepts is in the code (see *Settings*).

| Request | Value | What it does | Reply |
| --- | --- | --- | --- |
| `?2,0,0~` | — | Fades LED0 off (at its fade time); in always on mode it switches LED0 to always off first | the level LED0 ends at |
| `?2,0,1~` | — | Fades LED0 on to full brightness (at its fade time) when its mode allows | the level LED0 ends at (0 when it stays off) |
| `?2,0,2~` | — | Reads LED0's brightness: the level it is on at (or fading to), and while it is off the on level it will come on at | a level, never 0 |
| `?2,0,3~` | — | Reads what the sensor last reported | 0 none, 1 static presence, 2 motion |
| `?2,0,4~` | — | Reads whether LED0 is on (on or fading on) or off (off or fading off) | 1 on, 0 off |
| `?3,0,N~` | a level: 0 is off, and anything above full (`PWM_MAX_LEVEL` in `lights.h`) counts as full | Sets LED0's brightness; a non-zero N becomes the on level | the level set, or the kept on level when LED0 stays off |
| `?5,0,N~` | cm | Sets LED0's trigger distance (its day distance, the only one used while day and night mode is off) | the new value |
| `?7,0,N~` | s | Sets the off delay, one for both LEDs | the new value |
| `?8,0,0~` | — | Reads all settings | `LED0 distance~LED0 mode~LED1 distance~LED1 mode~LED0 fade time~off delay`, e.g. `150~1~30~1~3~30` |
| `?8,0,1~` | — | **New.** Reads every day and night setting (see *Day and night distances*) | `mode~night start~night end~LED0 night distance~LED1 night distance~night in effect`, e.g. `1~2200~700~60~20~0` |
| `?8,0,N~` | 5, 7, 13, 15, 17, 19 or 21–25 | Reads the setting that command N sets | the value |
| `?9,0,N~` | 0 = all, N = newest N | Reads the rolling log | log lines |
| `?10,0,N~` | 0 or 1 | Shows sensor, zone and LED status; 1 also reads the sensor's configuration back | status text |
| `?12,0,1~` | 1 only | Resets all settings, both modes included, to the defaults | the settings after, as `?8,0,0~` |
| `?13,0,N~` | 0, 1 or 2 | Sets LED0's light mode: 0 always off, 1 motion activated, 2 always on | the new mode |
| `?14,0,0~` | — | **New.** Turns LED1 off; in always on mode it switches LED1 to always off first | LED1's state: 1 on, 0 off |
| `?14,0,1~` | — | **New.** Turns LED1 on when its mode allows | LED1's state |
| `?14,0,2~` | — | **New.** Reads whether LED1 is on | 1 on, 0 off |
| `?15,0,N~` | cm | **New.** Sets LED1's trigger distance (its day distance) | the new value |
| `?17,0,N~` | 0, 1 or 2 | **New.** Sets LED1's light mode | the new mode |
| `?18,0,0~` | — | **New.** All off: sends each LED its own off command | `LED0~LED1` states, e.g. `0~0` |
| `?18,0,1~` | — | **New.** All on: sends each LED its own on command (LED0 to full brightness) | `LED0~LED1` states |
| `?18,0,2~` | — | **New.** Reads both LEDs' states | `LED0~LED1`, e.g. `1~0`: LED0 on, LED1 off |
| `?19,0,N~` | a fade time setting | **New.** Sets LED0's fade time, then shows it with a fade preview (see *Fade time*) | the new value |
| `?20,0,0~` | — | **New.** Reads the clock (see *Clock and time sync*) | `set~epoch~UTC offset`, e.g. `1~1798570991~-18000`; `0~0~0` while the clock is not set |
| `?20,0,1~` | — | **New.** Asks the server for the time now, as the first attempt of a new round | 1 started, 0 not (an attempt is running, or Wi-Fi is down) |
| `?21,0,N~` | cm | **New.** Sets LED0's night trigger distance | the new value |
| `?22,0,N~` | cm | **New.** Sets LED1's night trigger distance | the new value |
| `?23,0,N~` | a clock value | **New.** Sets when the night starts: hours × 100 + minutes, so 2230 is 22:30 and 700 is 07:00 | the new value |
| `?24,0,N~` | a clock value | **New.** Sets when the night ends | the new value |
| `?25,0,N~` | 0 or 1 | **New.** Sets day and night mode: 0 off, 1 on | the new mode |

Changed from the single-LED firmware, for clients to update:

- **Commands 4 and 6 are gone** (each replies 0 and changes nothing), and `?8,0,4~` and `?8,0,6~` reply 400 ERR. Command 6 was presenceHoldsLight, now always on (see *Zones*).
- **Command 5** was the farthest detection distance; it is now LED0's trigger distance.
- **Command 7** was motionTimeout, which included the sensor's own hold; it is now the off delay for both LEDs, counted from the last detection within the hold distance.
- **Command 16 is gone** (it replies 0 and changes nothing), and `?8,0,16~` replies 400 ERR. It was LED1's own off delay; command 7's off delay now serves both LEDs.
- **`?8,0,0~` and `?12,0,1~`** reply with six fields (above) instead of `min~max~presence~timeout~mode`; presenceHoldsLight is no longer among them, and the off delay is the last.
- **LED0's fades** all run at its fade time (command 19). Motion fades in no longer take a slower time of their own, nor commands a fixed one: both go by the one setting.

## On and off commands by mode

The mode decides whether a command may turn an LED on or off; a brightness sent with command 3 is never lost. "Zone empty" means the LED's zone is vacant: nobody has arrived within its trigger distance, or nothing has been detected within the hold distance for the off delay.

| Command | Always off | Motion activated, zone empty and LED off | Motion activated, zone occupied or LED on | Always on |
| --- | --- | --- | --- | --- |
| `?3,0,N~` (N > 0) | LED0 stays off; N becomes the on level; replies N | LED0 stays off; N becomes the on level for the next detection; replies N | LED0 jumps to N; N becomes the on level; replies N | LED0 jumps to N; N becomes the on level; replies N |
| `?3,0,0~` | LED0 off at once; replies 0 | LED0 off at once; replies 0 | LED0 off at once; replies 0 (see below) | Ignored; replies the level it stays at |
| `?2,0,1~` | Ignored; replies 0 | Ignored; replies 0 | Fades on to full; replies the full level | Fades on to full; replies the full level |
| `?2,0,0~` | Fades off; replies 0 | Fades off; replies 0 | Fades off and empties LED0's zone; replies 0 (see below) | Switches LED0 to always off (saved), which empties its zone and fades it off; replies 0 |
| `?14,0,1~` | Ignored; replies 0 | Ignored; replies 0 | LED1 on; replies 1 | LED1 on; replies 1 |
| `?14,0,0~` | LED1 off; replies 0 | LED1 off; replies 0 | LED1 off and empties LED1's zone; replies 0 (see below) | Switches LED1 to always off (saved), which empties its zone and switches it off; replies 0 |

- **All on and all off** (`?18,0,1~`, `?18,0,0~`) apply these rules to each LED on its own: with both in motion activated mode and someone standing in LED0's zone but beyond LED1's trigger distance, all on lights LED0 but leaves LED1 off, since nobody is in LED1's zone. Put LED1 in always on mode to keep it lit.
- **Command 3 jumps, command 2 fades.** `?3,0,N~` sets LED0's level at once and cancels any fade, a fade preview too; `?2,0,0~` and `?2,0,1~` fade at LED0's fade time. LED1 always switches at once.
- **Off in always on mode** (`?2,0,0~`, `?14,0,0~`, `?18,0,0~`): the LED's mode becomes always off and is saved to EEPROM, as `?13,0,0~` / `?17,0,0~` would, so it stays off, through motion and a power cut, until its mode is set again. `?3,0,0~` still leaves an always on LED0 as it is. Off in motion activated mode keeps the mode (below).
- **Turned off while someone is in the zone** (motion activated): an off command (`?2,0,0~`, `?14,0,0~`, or `?18,0,0~` for both) turns the LED off (LED0 fades, LED1 switches) and empties its zone at once, ending the off delay countdown for it, so the next motion within its trigger distance turns it on again; someone still moving there brings it straight back on. `?3,0,0~` turns LED0 off but leaves its zone as it is, so LED0 stays off while the zone is occupied, because motion only turns it on when someone arrives in an empty zone; after the zone has been empty for the off delay, the next arrival turns it on again.
- **Zone empty, LED0 on** in motion activated mode only happens briefly, while LED0 fades off after the off delay; a level sent then is kept for next time and the fade carries on.
- `?2,0,1~` fades LED0 to full brightness but doesn't change the on level.
- **Reading the LEDs:** `?2,0,2~` always returns LED0's brightness, never 0. `?2,0,4~`, `?14,0,2~` and `?18,0,2~` return 1 or 0 for on or off; LED0 counts as on from the moment a fade on starts and as off from the moment a fade off starts. The live level during a fade is on the status page (`?10,0,0~`).
- Every change and every ignored request is logged, for example `http: LED0 on level set to 100, stays off (motion activated, zone empty)` or `http: LED1 off, lightMode set to 0 (always off)`.

## Fade time

Every LED0 fade, on or off, by motion, a command or a mode change, runs at LED0's fade time, set with `?19,0,N~` and saved with the other settings. The time is per level, so a fade between two other levels takes its share: from the middle level to off takes about half as long as from full.

Fades are smooth at every fade time. A fade follows the clock in a straight line through the levels, which the brightness curve turns into an even change in how bright LED0 looks, and passes through the positions between whole levels too (`LED0_POSITION_SCALE` in `lights.cpp`), so the output moves one PWM duty count at a time, updated on every pass of the firmware's loop, rather than a whole level at a time. Even at the longest fade time each change is well under what the eye can tell apart, and none is held for long. The one step that remains is the first light out of off: the driver cannot end a pulse shorter than `LED0_MIN_PULSE_NS` (`lights.cpp`), so a fade starts there. A fade that is replaced part way, by another command or motion, carries on from wherever it had got to.

The fade time settings are numbered from the shortest to the longest, each with its time per level in `LED0_FADE_STEP_MS` (`lights.cpp`); the status page shows how long the one set takes from off to full.

| Fade time | Automate's name |
| --- | --- |
| 1 | Short |
| 2 | Medium |
| 3 | Long |
| 4 | Very Long |
| 5 | Extra Long |

Setting the fade time, even to the one already set, runs a **fade preview** so you can see it: from where LED0 is (or is heading), it fades off when it is on, or in to its on level when it is off, holds there briefly (`FADE_PREVIEW_HOLD_MS` in `lights.cpp`), then fades back. It runs in every light mode, as it always ends where it began.

- While the preview runs, LED0 reads as it was before it: `?2,0,2~`, `?2,0,4~` and `?18,0,2~` answer the level and state it returns to, so a room status never shows it turning on or off.
- Any other change to LED0 ends the preview at once and takes over from wherever it had got to: motion turning LED0 on, the off delay running out, an on or off command, a mode that changes it, or `?3,0,N~`. A new fade time sent during a preview starts a new one that still returns to where LED0 was before the first.
- The status page adds `fade preview` to the LED0 line while one runs, and the log shows its start and end.

## Clock and time sync

The light keeps the date, the time and the time zone, for features that run by the clock. It has no clock chip: it asks the Automate server (`automate_server` in `creds.h`, `GET /api/time` on port 80) and counts on from the answer with its own timer. The code is in `timesync.h` and `timesync.cpp` beside the sketch.

- **When it asks:** once Wi-Fi is up after boot, then at the sync interval (`TIME_SYNC_INTERVAL_MS` in `timesync.cpp`, where the other times below are too). An attempt that is due waits for Wi-Fi and for LED0 to finish a fade (neither counts as a failure), as connecting can hold the light's loop up: hardly at all normally, and for `TIME_SERVER_CONNECT_TIMEOUT_MS` at most when the server's host is down.
- **A failed sync** (server not reachable, no whole reply within `TIME_REPLY_TIMEOUT_MS`, or a reply that is not a 200 with every number in range) is tried again after the retry interval (`TIME_SYNC_RETRY_INTERVAL_MS`). After `TIME_SYNC_ATTEMPTS` failures in a row the light gives up for that round, keeps the clock running on what it has, and starts the next round a sync interval later.
- **Never set:** until the first sync succeeds there is no time. `clockIsValid()` is false, `?20,0,0~` replies `0~0~0`, and anything that depends on the time must stay off. The light then asks at the retry interval until it has the time; only the first failures, a round's worth, are logged, so hours without the server do not fill the log. Once set, the clock stays valid until the light restarts.
- **Time zone and daylight saving:** the server sends its UTC offset and, when one is coming, the moment the offset next changes and what it changes to, so the clock changes over on the second without waiting for a sync.
- **Reading it:** `?20,0,0~` replies `set~epoch~UTC offset`: the epoch in seconds since 1970-01-01 UTC and the offset in seconds, local time being their sum. The status page shows the local date and time, how long ago it was synced and when the server is asked next. In the firmware, `readLocalTime(now)` fills a `struct tm` and returns false while the clock is not set.
- **In the log:** `clock set: Tue 2026-12-29 14:03:11 UTC-05:00` for the first sync, `clock synced (+<correction> ms): …` for each later one with the correction it made, `time sync failed (<reason>), attempt <n> of <attempts>` for a failure, and `…, given up after <attempts> attempts, clock kept` when a round ends without one.

## Day and night distances

Each LED has two trigger distances: its **day** distance (commands 5 and 15) and its **night** distance (commands 21 and 22). Day and night mode (command 25) decides which is used; its default is `DAY_NIGHT_MODE_DEFAULT` in `settings.cpp`.

- **Off (0):** each LED goes by its day distance at all hours. The night distances and the night's start and end are kept but do nothing, so the day commands are the only ones that matter.
- **On (1):** each LED goes by its night distance from the night's start (command 23) up to its end (command 24), and by its day distance the rest of the day. Both LEDs share the one night.
- **Needs the clock:** the light tells night from day by its clock (see *Clock and time sync*). Until the clock has been set, there is no time to go by and the mode acts as off: the day distances are used, and the status page says `clock not set, day distances in effect`. The setting itself stays on, so the night distances take over at the next check of the time after the first sync. Once set, the clock keeps running through failed syncs, and the night keeps coming.
- **The night's times** are clock values, hours × 100 + minutes: `?23,0,2230~` starts the night at 22:30, `?24,0,700~` ends it at 07:00, and `?24,0,5~` at 00:05. Replies and reads give the same form, without leading zeros (`700`). A value that names no time (2400, 1275) replies 400 ERR. A night whose end is before its start runs past midnight (22:00–07:00); the start minute is night and the end minute is day; a start and end at the same minute make a night with no length, so it is always day.
- **At the change-over** (checked every `DAY_NIGHT_CHECK_INTERVAL_MS`, in `BathroomLight.ino`, and at once when a day and night setting changes) the log says `night distances in effect: LED0 60cm, LED1 20cm` or `day distances in effect: …`, and the sensor's detect range becomes the farther of the two distances now in effect. Everything in *Zones* then goes by the distances in effect: arriving, the hold distance and the status page's zone lines. A zone occupied at the change-over is not emptied; it is held, or runs out its off delay, by the new hold distance.
- **Reading:** `?8,0,1~` replies `mode~night start~night end~LED0 night distance~LED1 night distance~night in effect`, the last field 1 while the night distances are the ones in effect. `?8,0,0~` is unchanged, and its two distances are always the day distances.

## Settings

These settings are stored in EEPROM and survive a reboot; each takes effect as soon as it is set.

| Setting | Set | Read | Effect |
| --- | --- | --- | --- |
| LED0 trigger distance (cm) | `?5,0,N~` | `?8,0,5~` | Motion up to this distance turns LED0 on |
| LED0 light mode | `?13,0,N~` | `?8,0,13~` | 0 always off, 1 motion activated, 2 always on |
| LED0 on level | `?3,0,N~` (N > 0) | `?2,0,2~` while LED0 is off | The level motion and always on mode fade LED0 in to (see *Light modes*) |
| LED0 fade time | `?19,0,N~` | `?8,0,19~` | How long LED0's fades take (see *Fade time*) |
| LED1 trigger distance (cm) | `?15,0,N~` | `?8,0,15~` | Motion up to this distance turns LED1 on |
| Off delay (s), both LEDs | `?7,0,N~` | `?8,0,7~` | Time from the last detection within the hold distance to the motion activated LEDs that are on turning off |
| LED1 light mode | `?17,0,N~` | `?8,0,17~` | 0 always off, 1 motion activated, 2 always on |
| Day and night mode | `?25,0,N~` | `?8,0,25~` | 0 off, 1 uses the night trigger distances during the night (see *Day and night distances*) |
| Night start | `?23,0,N~`, a clock value | `?8,0,23~` | When the night distances take over |
| Night end | `?24,0,N~`, a clock value | `?8,0,24~` | When the day distances come back |
| LED0 night trigger distance (cm) | `?21,0,N~` | `?8,0,21~` | LED0's trigger distance during the night |
| LED1 night trigger distance (cm) | `?22,0,N~` | `?8,0,22~` | LED1's trigger distance during the night |

- Each setting's range and default are in the code, not here: the defaults are the constants `applyDefaultSettings()` fills in, and the limits the ones `triggerRangeValid()` and `offDelayValid()` check, all in `settings.cpp`, with the fade time's in `settings.h` (`LED0_FADE_TIME_MIN`, `LED0_FADE_TIME_MAX`).
- A set replies with the new value; an out-of-range value replies 400 ERR and changes nothing.
- The two LEDs' trigger distances are independent: either may be the larger. The sensor detects out to the larger of the two in effect (day or night).
- The sensor places targets in distance gates (`resolution` on `?10,0,1~` shows what it holds), so a trigger distance is only as fine as a gate.
- `?12,0,1~` resets them all to the defaults (the on level too, without changing a lit LED0's level), sends the sensor the detect range the defaults call for, takes each LED to its default light mode and replies with the settings after, as `?8,0,0~` does. Any other value replies 400 ERR, so a mistyped request can't wipe the settings.
- **Saving:** changes, the on level included, are written at most once per save interval (`SETTINGS_SAVE_INTERVAL_MS` in `settings.h`), to limit flash wear: dragging the accent slider sets the on level many times but costs one write. Boot counts as a write, so the first save is at least one interval after power-up. Several changes in one window cost one write, and nothing is written if a setting was changed back. A reboot before the write loses the pending change; the status page shows `EEPROM: pending, writes in Ns` meanwhile.
- **Upgrading:** settings are kept only for the settings code that saved them. `settings.cpp` stamps the settings with an ID from its own compile date and time, so on the first boot after an upload in which it was compiled again the EEPROM is wiped and the defaults are stored; the log shows `no settings from this firmware: EEPROM wiped, using defaults`. The Arduino IDE compiles `settings.cpp` again when it, `settings.h`, `common.h` or `log.h` has changed, and whenever it builds the whole sketch afresh (the first build after the computer or the IDE's build cache was cleared, or after a board option or the core changed). An upload that changes only other files (the commands, the sensor, the lights) keeps the old stamp, and so keeps the settings. Missing or damaged settings are wiped the same way.

## Status and log replies

`?10,0,0~` returns live status instantly; `?10,0,1~` also reads back what the C4002 holds (which takes a moment, reports paused meanwhile). This sample has someone at the sink; its numbers are only what that light held at the time:

```text
sensor:              configured
reports:             812 ok, 0 bad checksum, last 0.1s ago
target:              motion (2)
presence target:     28 cm, energy 41
motion target:       25 cm, energy 63, speed -40 cm/s
LED0 zone:           occupied (held within 150 cm), last detection 0s ago, vacant in 29s
LED0:                level 255, target 255, on level 255
LED1 zone:           occupied (held within 150 cm), last detection 0s ago, vacant in 29s
LED1:                on
settings:
  LED0:              mode 1 (motion activated), within 150 cm (night 60 cm)
  LED0 fade:         time 3, 3.1 s from off to full
  LED1:              mode 1 (motion activated), within 30 cm (night 20 cm)
  off delay:         30 s, both LEDs
  day/night:         on, night 22:00-07:00, day distances in effect
  detect range:      0-150 cm (sent to the sensor)
  EEPROM:            saved
clock:
  time:              Tue 2026-12-29 14:03:11 UTC-05:00
  last sync:         3541 s ago
  next sync:         in 39658 s, 0 failed in a row (last failure: none)
fixed configuration:
  report period:     0.1 s
  resolution:        20 cm gates
  disappear delay:   5 s
  motion sens.:      high
  presence sens.:    medium
```

| Line | Meaning |
| --- | --- |
| sensor | `configured`, or `not answering yet, retrying` while the sensor is starting or missing |
| reports | Valid frames, frames with a bad checksum (a rising count means UART noise), and the age of the last detection report |
| target | The sensor's last state: none (0), static presence (1) or motion (2) |
| presence / motion target | Each target the zones are checked against: its distance, its energy (0 = none), and the motion target's speed |
| LED0 zone · LED1 zone | `vacant` with the LED's trigger distance in effect (day or night), or `occupied` with its hold distance, the time since the last detection within it and the countdown to vacant; tracked in every mode |
| LED0 | Current level, the level a fade is heading to, and the on level; `fade preview` while one runs |
| LED1 | `on` or `off` |
| settings | The stored settings, each LED's on one line with its day and night trigger distances, LED0's fade time with how long a fade from off to full takes, day and night mode with the night's start and end and which distances are in effect (`clock not set, day distances in effect` while the mode is on with no time to go by), the range sent to the sensor, and `EEPROM: saved` or `pending, writes in Ns` |
| clock | The local date and time with the UTC offset, or `not set`; how long ago the server last set it, or `never`; and when it is asked next (`reading the server's reply` while an attempt runs), with the failed attempts in a row and why the last one failed |

`?9,0,0~` returns the rolling log (the newest entries, as many as it keeps, `LOG_CAPACITY` in `log.cpp`, oldest first; `?9,0,N~` for the newest N), stamped with uptime. Walking up to the sink and back out looks like this:

```text
+0d 00:10:02  motion at 140cm: LED0 fading in to 255
+0d 00:10:06  motion at 30cm: LED1 on
+0d 00:11:20  nothing within 150cm for 30s: LED0 fading off
+0d 00:11:20  nothing within 150cm for 30s: LED1 off
+0d 00:11:35  always on: LED1 on
+0d 00:11:35  http: LED1 lightMode set to 2
+0d 00:12:10  http: LED0 fadeTime set to 4
+0d 00:12:10  fade preview: LED0 fading to 0, then back to 255
+0d 00:12:21  fade preview: LED0 back at 255
```

## Examples

Ready to paste; replace the host if yours differs.

```bash
# the LEDs
curl "http://BathroomLight.home:4000/?14,0,1~"   # LED1 on (when its mode allows)
curl "http://BathroomLight.home:4000/?18,0,0~"   # all off
curl "http://BathroomLight.home:4000/?18,0,2~"   # LED0~LED1, e.g. 1~0

# a setting, a light mode and LED0's brightness
curl "http://BathroomLight.home:4000/?15,0,40~"  # LED1's trigger distance, in cm
curl "http://BathroomLight.home:4000/?17,0,2~"   # LED1 always on
curl "http://BathroomLight.home:4000/?3,0,80~"   # in motion mode with nobody in its zone this only sets the next on level

# settings and diagnostics
curl "http://BathroomLight.home:4000/?8,0,0~"    # LED0 distance~LED0 mode~LED1 distance~LED1 mode~LED0 fade time~off delay
curl "http://BathroomLight.home:4000/?10,0,0~"   # status
curl "http://BathroomLight.home:4000/?9,0,20~"   # the newest log lines, as many as asked for

# day and night: the night from 22:30 to 06:45
curl "http://BathroomLight.home:4000/?23,0,2230~"
curl "http://BathroomLight.home:4000/?24,0,645~"
curl "http://BathroomLight.home:4000/?25,0,1~"   # on (0 = off: day distances at all hours)
```

From the node API: `callPico('BathroomLight', 18, 2)` returns `1~0`; `callPico('BathroomLight', 8, 17)` returns LED1's mode.

## Timing and hardware notes

| Item | How it works, and where its values are |
| --- | --- |
| LED0 fades (motion, commands, mode changes, off delay) | The fade time sets the time per level (`LED0_FADE_STEP_MS` in `lights.cpp`). Each fade moves through the positions between levels (`LED0_POSITION_SCALE`), a duty count at a time (see *Fade time*) |
| LED1 | Switches at once in every case |
| Sensor report period | `RADAR_REPORT_PERIOD` in `radar.cpp`; an LED reacts to motion in its zone on the next report |
| Sensor resolution | The finer of the sensor's two gate sizes (`RADAR_RESOLUTION` in `radar.cpp`), which sets how far it sees (`RADAR_RANGE_LIMIT_CM` in `settings.cpp`) |
| Off delay | One for both LEDs, counted from the last detection within the hold distance; plus the sensor's own hold (`RADAR_DISAPPEAR_DELAY_S` in `radar.cpp`) when you leave its view altogether |
| LED0 PWM | On GP19 (physical pin 25), driving a TC4420 and MOSFET. Its resolution, clock divider and frequency are `PWM_DUTY_MAX`, `PWM_CLOCK_DIVIDER` and `PWM_FREQUENCY_HZ` in `lights.h`; no pulse is shorter than `LED0_MIN_PULSE_NS` (`lights.cpp`), as the driver cannot end a shorter one (shorter ones left the LEDs fully on) |
| LED1 output | On/off on GP18 (physical pin 24); GP18 shares GP19's PWM slice but stays a plain GPIO |
| Brightness curve | CIE 1931 lightness (`ANTI_LOGARITHMIC_TABLE` in `lights.cpp`): half the level looks about half as bright, and the lowest level's pulse is just above the minimum |
| On-board LED | Lit during start-up, then a short blink for every command (`ACTIVITY_LED_BLINK_MS` in `lights.cpp`) |
| EEPROM writes | At most one per save interval (`SETTINGS_SAVE_INTERVAL_MS` in `settings.h`) |
| Time sync | At boot and then at the sync interval; a failed attempt is tried again after the retry interval, and after a round's attempts the next round starts a sync interval later (`TIME_SYNC_INTERVAL_MS`, `TIME_SYNC_RETRY_INTERVAL_MS` and `TIME_SYNC_ATTEMPTS` in `timesync.cpp`) |
| Day and night | The time is checked against the night's start and end every `DAY_NIGHT_CHECK_INTERVAL_MS` (`BathroomLight.ino`) |

The Pico W's 3.3 V regulator is held in PWM mode at boot to keep its ripple low. Wi-Fi network, password and hostname live in `creds.h` (git-ignored), with the Automate server's address.