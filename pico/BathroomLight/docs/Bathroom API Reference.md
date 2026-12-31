# Bathroom API Reference

Nov 15, 2026 · @Ben

The bathroom is its own room in the Automate API, `www/nodeapi/bathrm.js`, with one device, `bthr-light1` (the BathroomLight Pico W at `bathroomlight.home`, port 4000), which drives two lights:

- **accent**: the Pico's LED0, dimmable.
- **main**: the Pico's LED1, on or off only.

Each light has its own mode and trigger distance (one for the day and one for the night), and one off delay serves both; presence hold is always on (anyone within the farther of the two distances, moving or still, keeps every light that is on lit) and has no command. Every command below is a `GET` route of the Automate API and comes back as JSON. The firmware's own commands are in `BathroomLight API Command Reference.md` alongside.

## Calling the API

The room's status and scenes have routes of their own; the light's commands go below `/api/bathrm/light/`, the same way the living room's and bedroom's devices sit below `/api/livingrm/` and `/api/bedrm/`.

| Kind | Request | Example |
| --- | --- | --- |
| Room status | `/api/bathrm/status` | `/api/bathrm/status` |
| Room scene | `/api/bathrm/scenes/<scene>` | `/api/bathrm/scenes/on` |
| Light command | `/api/bathrm/light/<command>` | `/api/bathrm/light/bthr-light1_mainon` |
| Light command with a value | `/api/bathrm/light/<command>?value=<value>` | `/api/bathrm/light/bthr-light1_accent_set?value=128` |

- Commands ending in `_set` take a value, sent as `?value=`.
- A value must be a whole number, not negative and no larger than the API passes on (`sendPicoCode()` in `www/nodeapi/rooms.js`); leading zeros are dropped (`0128` sends `128`). Anything else returns `bthrXmit: non-numeric value` or `bthrXmit: out-of-range value` without contacting the light.
- Every reply is a JSON string (the response body is `"128"`), except the room status, which is an object. Numbers arrive as strings, so compare against `"0"` or convert with `Number()`.
- The API gives up on a light that has not answered within its time limit for a device (`PROCESS_TIMEOUT` in `www/nodeapi/rooms.js`); most replies are immediate, and `bthr-light1_sensor` takes a moment longer, as the light reads its sensor back first.

## Room routes

These match the living room's and bedroom's (`/api/livingrm/status`, `/api/livingrm/scenes/on`). The bathroom's `lights-on` and `lights-off` scenes are its `on` and `off`; the living room's `lights-on` leaves the bathroom out. `/api/scenes/all-off` sends both lights their off command (`bthr-light1off`) as `off` does, which switches a light in Stay On to Keep Off and turns a light in Automatic off while leaving it in Automatic, and `/api/scenes/all-on` sets both to Stay On as `on` does.

| Route | What it does | Reply |
| --- | --- | --- |
| `/api/bathrm/status` | Reads both lights' on / off states in one request and builds the room status | Room status object (below) |
| `/api/bathrm/scenes/on` | Sets both lights to Stay On (`bthr-light1_accent_mode_set` then `bthr-light1_main_mode_set`, both 2), which lights each at once whoever is in the room | `"OK"` straight away, without waiting for the light |
| `/api/bathrm/scenes/off` | Sends both lights their off command (`bthr-light1off`): a light in Stay On switches to Keep Off, a light in Automatic turns off with its zone cleared and stays in Automatic | `"OK"` straight away, without waiting for the light |

`/api/bathrm/status` returns the same `{ devices, HVAC }` shape as the living room's and bedroom's status, with two devices and the thermostat's state as `HVAC`:

```json
{
  "devices": [
    { "id": "ambient", "name": "Ambient Light", "value": "0", "status": false, "unanswered": false },
    { "id": "accent", "name": "Accent Lights", "value": "1", "status": true, "unanswered": false }
  ],
  "HVAC": { "running": 0, "sensor": 0, "reply": null }
}
```

| Field | Values | Meaning |
| --- | --- | --- |
| `devices[].id` | `"ambient"` (the main light) / `"accent"` | The id the light's button on the page names |
| `devices[].value` | `"1"` / `"0"`, or an error string | On (or fading on) / off (or fading off), whether motion or the website turned it on |
| `devices[].status` | `true` / `false` / `null` | On, off, or unknown: the light is offline and both rows hold the error |
| `devices[].unanswered` | `true` / `false` | `true` for an error that says the light did not answer |

## Light commands

Send these as `/api/bathrm/light/<command>`, a value as `?value=<N>`. Accent levels run from 0 (off) up to full (`PWM_MAX_LEVEL` in the firmware's `lights.h`) and are perceptual: half the level looks about half as bright.

| Command | Value | What it does | Reply |
| --- | --- | --- | --- |
| `bthr-light1on` | — | Both lights on, each when its mode allows; the accent fades to full | `"accent~main"` states after, e.g. `"1~0"` |
| `bthr-light1off` | — | Both lights off, each as its own off command does | `"accent~main"` states after |
| `bthr-light1_states` | — | Reads both lights | `"accent~main"`, 1 on, 0 off |
| `bthr-light1_accent` | — | Reads the accent's brightness: where it is (or is fading to) while on, where it will come on while off | A level, never `"0"` |
| `bthr-light1_accent_menu` | — | Reads the brightness, the mode and the on / off state in one request, for the Accent menu | `"level~mode~state"`, e.g. `"180~1~0"` |
| `bthr-light1_accenton` | — | Fades the accent on to full when its mode allows | The level it ends at |
| `bthr-light1_accentoff` | — | Fades the accent off; in Stay On it switches the accent to Keep Off, in Automatic it stays in Automatic | The level it ends at |
| `bthr-light1_accent_state` | — | Reads whether the accent is on | `"1"` / `"0"` |
| `bthr-light1_accent_set` | A level | Sets the accent's level at once, no fade. A non-zero level always becomes the on level, even when the mode keeps the light off | The level set, or the kept on level when the light stays off |
| `bthr-light1_mainon` | — | Turns the main light on when its mode allows | `"1"` / `"0"`, its state after |
| `bthr-light1_mainoff` | — | Turns the main light off; in Stay On it switches the main light to Keep Off, in Automatic it stays in Automatic | `"1"` / `"0"` |
| `bthr-light1_main_state` | — | Reads whether the main light is on | `"1"` / `"0"` |
| `bthr-light1_main_menu` | — | Reads the main light's mode and on / off state in one request, for the Ambient menu | `"mode~state"`, e.g. `"1~1"` |
| `bthr-light1_motion` | — | Reads what the motion sensor last reported | `"0"` nobody, `"1"` still, `"2"` motion |

## Light modes

Each light has its own mode, saved on the light, so it survives a power cut.

| Command | Value | What it does | Reply |
| --- | --- | --- | --- |
| `bthr-light1_accent_mode` · `bthr-light1_main_mode` | — | Reads the mode | `"0"`, `"1"` or `"2"` |
| `bthr-light1_accent_mode_set` · `bthr-light1_main_mode_set` | 0, 1 or 2 | Switches the mode; the light's zone is emptied and the off delay countdown cleared for it, then the light goes straight to what the new mode calls for, so Automatic starts dark until the next movement within its distance | The new mode |

| Mode | Website label | Light | What on / off commands can still do |
| --- | --- | --- | --- |
| `2` | Stay On | On and stays on | Off switches the light to Keep Off (saved on the light); the accent's level still changes, and a level of 0 is ignored |
| `1` | Automatic | On when someone comes within its trigger distance, off after the off delay with nobody there | On works only while someone is within its distance (or it is already on); off works: the accent fades off, the main light switches off, and the off delay countdown is cleared for it, so the next movement within its distance turns it on again |
| `0` | Keep Off | Off and stays off | On is ignored; an accent level is kept for later |

So in Automatic, `bthr-light1on` lights only a light whose trigger distance you are within: from across the room that can be the accent and not the main light, when the accent's distance is the longer. The bathroom's `on` scene and `/api/scenes/all-on` set both lights to Stay On instead, so they light both wherever you are, and after either, the bathroom's `off` and `lights-off` scenes and `/api/scenes/all-off` turn the lights off by switching them to Keep Off, where motion leaves them off until a mode is changed.

## Motion sensor settings

| Setting | Read | Set | Effect |
| --- | --- | --- | --- |
| Accent trigger distance (cm) | `bthr-light1_accent_range` | `bthr-light1_accent_range_set?value=<N>` | Motion this close turns the accent on |
| Accent fade time | `bthr-light1_accent_fade` | `bthr-light1_accent_fade_set?value=<N>` | How long every accent fade takes, one of the light's fade time settings, numbered from 1 for the shortest (Short, Medium, Long, Very Long and Extra Long in the Settings window). Setting it (even to the time already set) shows the fade: the accent fades off if on, or in to its on level if off, holds briefly, then fades back |
| Main trigger distance (cm) | `bthr-light1_main_range` | `bthr-light1_main_range_set?value=<N>` | Motion this close turns the main light on |
| Off delay (s), for both lights | `bthr-light1_delay` | `bthr-light1_delay_set?value=<N>` | Time with nobody within the farther of the two trigger distances before the lights that are on turn off |
| Day and night mode | `bthr-light1_daynight` | `bthr-light1_daynight_set?value=<N>` | 0: each light goes by its trigger distance above (its day distance) at all hours. 1: each goes by its night trigger distance during the night. One mode and one night for both lights |
| Night start | `bthr-light1_night_start` | `bthr-light1_night_start_set?value=<N>`, a clock value | When the night trigger distances take over |
| Night end | `bthr-light1_night_end` | `bthr-light1_night_end_set?value=<N>`, a clock value | When the day trigger distances come back |
| Accent night trigger distance (cm) | `bthr-light1_accent_night_range` | `bthr-light1_accent_night_range_set?value=<N>` | Motion this close turns the accent on during the night |
| Main night trigger distance (cm) | `bthr-light1_main_night_range` | `bthr-light1_main_night_range_set?value=<N>` | Motion this close turns the main light on during the night |

The light holds each setting's range and default, and checks every value it is sent: they are in the firmware's `settings.cpp` (the defaults `applyDefaultSettings()` fills in, and the limits `triggerRangeValid()` and `offDelayValid()` check) and `settings.h` (`LED0_FADE_TIME_MIN`, `LED0_FADE_TIME_MAX`).

| Command | What it does | Reply |
| --- | --- | --- |
| `bthr-light1_config` | Reads every setting and both modes | `"accent range~accent mode~main range~main mode~accent fade~off delay"`, e.g. `"150~1~30~1~3~30"` |
| `bthr-light1_daynight_config` | Reads every day and night setting | `"mode~night start~night end~accent night distance~main night distance~night in effect"`, e.g. `"1~2200~700~60~20~0"`; the last field is `1` while the night distances are the ones in effect now |
| `bthr-light1_reset` | Puts every setting, both modes and the day and night settings included, back to its default | As `bthr-light1_config` |

- Fill a settings form from the one `bthr-light1_config` read: `const [accentRange, accentMode, mainRange, mainMode, accentFade, offDelay] = reply.split('~');`.
- While the fade is shown, the accent's state, brightness and the room status read as they were before it, and any other change to the accent (motion, a command, a mode) ends the preview and takes over.
- `bthr-light1_config` is unchanged by day and night mode: its two distances are always the day distances. Fill a day and night form from the one `bthr-light1_daynight_config` read: `const [dayNightMode, nightStart, nightEnd, accentNightRange, mainNightRange, nightInEffect] = reply.split('~');`.
- **Clock values.** The night's start and end are hours × 100 + minutes, sent and answered as a plain number with no leading zeros: `2230` is 22:30, `700` is 07:00, `5` is 00:05 and `0` is midnight. The API drops leading zeros itself, so `?value=0700` reaches the light as `700`. The minutes must be under 60, so the light refuses a value that names no time (`2400`, `1275`). A night whose end is before its start runs past midnight (22:00 to 07:00); the start minute is night and the end minute is day; a start equal to the end is never night.
- **No clock, no night.** The light tells night from day by its clock (`bthr-light1_time`, below). While the clock has never been set, day and night mode acts as off and the day distances are used, though `bthr-light1_daynight` still reads `1`; the night distances take over at the light's next check of the time after the first sync. The last field of `bthr-light1_daynight_config` says which distances are in effect.
- A value outside its range is refused by the light and returns `commonAPIRequest: invalid response`; nothing changes. That includes a mode other than 0 or 1, a clock value that names no time, and a distance outside the range the sensor covers. The trigger distances are independent.
- `bthr-light1_reset` needs no confirmation from the light, so ask the user before sending it.

## Diagnostics

These return several lines of plain text with their line breaks kept (`\n` in the JSON string).

| Command | Value | What it returns |
| --- | --- | --- |
| `bthr-light1_log` | — | The whole rolling log, as many lines as the light keeps (`LOG_CAPACITY` in the firmware's `log.cpp`), oldest first |
| `bthr-light1_log_set?value=<N>` | N (0 = all) | The newest N log lines |
| `bthr-light1_status` | — | Live sensor, zones, both lights and settings |
| `bthr-light1_sensor` | — | As `bthr-light1_status`, plus what the sensor itself holds, which takes a moment longer to read |

The light's clock, set from this API's `GET /api/time` at boot and again at its sync interval (see *Clock and time sync* in the firmware's reference), answers one line:

| Command | Value | What it returns |
| --- | --- | --- |
| `bthr-light1_time` | — | `set~epoch~UTC offset`, e.g. `1~1798570991~-18000`: the epoch in seconds since 1970 UTC and the offset in seconds; `0~0~0` while the clock has never been set |
| `bthr-light1_time_sync` | — | Has the light ask for the time now: `1` started, `0` not (an attempt is running, or its Wi-Fi is down) |

## Errors

Errors from the light and its commands come back as ordinary JSON strings with HTTP 200, so check the reply text rather than the status code; only a wrong route answers 404.

| Reply | Meaning |
| --- | --- |
| `bthrXmit: non-numeric value` · `out-of-range value` | The `_set` value was missing, not a whole number, or larger than the API passes on; nothing was sent |
| `bthrXmit: invalid command` | The command name is not in the table (the old `bthr-light1_rangemin`, `_timeout` and the like are gone) |
| `commonAPIRequest: invalid response` | The light refused the request (HTTP 400 `ERR`): a value out of range, or a clock value that names no time; nothing changed |
| `commonAPIRequest exception: <reason>` | The light did not answer within the API's time limit (`PROCESS_TIMEOUT`): off Wi-Fi, powered off or rebooting |
| HTTP 404 | The route is wrong (an unknown room, device or scene) |

## Building the UI

- **The lights change by themselves.** Read their state (`/api/bathrm/status`, `bthr-light1_states`) rather than remembering what was sent.
- **The mode can refuse a command,** and the reply still comes back normally, so read the state back.
- **One request at a time.** The light serves a single client at a time, so send settings one after another (await each).
- **Settings save to the light's flash after a delay** (`SETTINGS_SAVE_INTERVAL_MS` in the firmware's `settings.h`), the accent's on level (the last non-zero `bthr-light1_accent_set`) and the day and night settings included; a power cut before then reverts them. `bthr-light1_status` shows `EEPROM: pending, writes in Ns` until they are stored.
