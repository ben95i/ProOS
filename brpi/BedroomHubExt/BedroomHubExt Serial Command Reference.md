# BedroomHubExt Serial Command Reference

Every serial command `BedroomHubExt.ino` answers, what it does and what it replies. The board is an ATmega328P on the bedroom hub's external serial port #2; it drives the ambient lights (the bed's WS2812 strip) and the bed motor, and has four general-purpose inputs and two general-purpose outputs.

## The link

| | |
| --- | --- |
| Port | Hardware UART, 8N1, at the hub's baud rate (`serialBaudRate` in the sketch): pin 0 RX, pin 1 TX |
| Command | `<9,9,RRDDD>` then a line feed: a 2-digit register `RR` and 3-digit data `DDD` |
| Reply | `\|text\|` then a line feed |
| Registers | The hub sends registers 11–20 to this board; it uses 11, 12, 13, 14, 16 and 17 |

`<9,9,11005>` is register 11, data 005 (start the rainbow effect), and its reply is `|BHE: OK|`.

Each command gets exactly one reply. A command that changes the strip is answered first and acted on straight after, so the reply is never held up by the LEDs. A frame that stops arriving part-way is dropped once the link has been idle for a moment (`FRAME_ABANDON_MS` in the sketch), so it cannot absorb the retry that follows.

### From the Pi and from Automate

| From | How |
| --- | --- |
| The Bedroom Pi's shell | `ztermcom /dev/ttyAMA0 <code>`, e.g. `ztermcom /dev/ttyAMA0 11005` |
| The Bedroom Pi's API | `GET /api/serial/hub?code=<code>` for any code, or the command's own route, e.g. `GET /api/bed/inputs`; the routes that exist are in the tables below and listed under *Bedroom Pi API routes* |
| Automate | `GET /api/bedrm/bed/<command>`; the commands that exist are in the tables below |

A command with no Automate name can still be sent through the Pi. A Pi route answers what `ztermcom` printed, the board's reply between its `|` marks.

## Replies

| Reply | Meaning |
| --- | --- |
| `BHE: OK` | Done, or accepted and about to be done |
| `BHE: ERROR!` | Not a command: an unknown register or data value, a value out of range, or a badly formed frame |
| `BHE: WAIT` | Motor: it must rest before reversing; send the command again shortly |
| `BHE: COOLDOWN` | Motor: its run budget is used up; it must rest |
| `BHE: by Ben Provenzano III` | The reply to the hello command |
| A number | A state or a level, as each command says |

## Register 11: control

### Strip

| Code | Automate | Does | Reply |
| --- | --- | --- | --- |
| `11000` | | Hello | `BHE: by Ben Provenzano III` |
| `11001` | `bed_leds_off` | Stops any effect and fades the strip to black (the fade's length is `STOP_FADE_MS` in the sketch) | `BHE: OK` |
| `11002` | `bed_leds_pause` | Freezes the running effect on its current frame | `BHE: OK` |
| `11003` | | Is the strip showing any light? | `1` lit, `0` blank |
| `11004` | | The brightness level last set with register 16 | `0`–`255`, lit or blank (`11003` says which) |
| `11012` | `bed_leds` | The strip's whole state, four fields split by `~` (below) | `lit~level~shown~running`, as `1~233~9~1` |

The strip state (`11012`) is what Automate draws the Ambient menu from, in one request, and what the bedroom's room status reads for the Ambient button's status icon (a play while an effect runs, a green dot while lit, a black dot while off). The Automate API decodes it before it answers the page (`decodeLightsState()` in `www/nodeapi/bedrm.js`): an effect's number in `shown` becomes the Automate command that starts the effect (`9` → `bed_leds_au`), while `c` and `0` stay as they are, so `1~233~9~1` reaches the page as `1~233~bed_leds_au~1` and `1~120~c~0` unchanged.

| Field | Holds |
| --- | --- |
| `lit` | `1` while any LED is lit, at any brightness, `0` while the strip is blank (what `11003` answers) |
| `level` | The brightness level last set with register 16, `0`–`255`, whether the strip is lit or blank (what `11004` answers) |
| `shown` | What the strip was last given: an effect's own command number, `5` rainbow, `6` cycle, `7` sweep, `8` stars, `9` aurora, `10` comet, `11` ripples; `c` for a solid colour (registers 12 to 14), whichever colour; `0` for nothing, as after `11001` or a restart |
| `running` | `1` while the effect in `shown` is animating, `0` while it is paused (`11002`) or there is none |

| Reply | The strip |
| --- | --- |
| `1~233~9~1` | Aurora running at level 233 |
| `1~233~9~0` | Aurora paused on a lit frame |
| `1~120~c~0` | A solid colour at level 120 |
| `0~120~c~0` | The colour black: a colour is set, but nothing is lit |
| `0~255~0~0` | Off |

A running effect can be on a dark frame for a moment, so `lit` may be `0` while `running` is `1`. Reading the state changes nothing on the strip and takes no frame from a running effect.

### Effects

Starting an effect replaces whatever the strip was showing, fading in over it rather than cutting in (the fade's length is `EFFECT_START_FADE_MS` in `effects.cpp`). No effect jumps: whatever appears or changes colour in one eases in. The effects are in `effects.cpp`, with the constants that tune them. An effect runs until another one, a colour or `11001` replaces it; `11002` freezes it, and starting it again restarts it from the beginning.

| Code | Automate | Pi API route | Effect |
| --- | --- | --- | --- |
| `11005` | `bed_leds_rb` |  | Rainbow: the whole colour wheel spread along the strip, turning |
| `11006` | `bed_leds_cy` |  | Colour cycle: the whole strip one colour, moving round the wheel |
| `11007` | `bed_leds_sw` |  | Loading bar: a bar with a soft front fills the strip from one end, then the other, in a new colour pair each time; between passes the full bar eases to the next background |
| `11008` | `bed_leds_st` | `/api/bed/leds/effect/stars` | Stars: single pixels fade up to a soft white and back on a faint blue |
| `11009` | `bed_leds_au` | `/api/bed/leds/effect/aurora` | Aurora: green, teal and violet curtains drifting, with dark gaps |
| `11010` | `bed_leds_cm` | `/api/bed/leds/effect/comet` | Comet: a wide bright head with a fading tail crosses the strip over a dim glow of the opposite colour, each pass a new colour, the glow easing over from the last pass's as the pass begins |
| `11011` | `bed_leds_rp` | `/api/bed/leds/effect/ripples` | Ripples: one ring of colour after another blooms at the middle, easing up from nothing as it starts, and spreads to both ends, fading as it goes, each ring a new colour |

Each replies `BHE: OK`.

### Strip power mode

| Code | Pi API route | Does | Reply |
| --- | --- | --- | --- |
| `11024` | `/api/bed/leds/power-mode` | Reads the strip's power mode (register 17 sets it) | `1` 1x, `2` 2x |

### Bed motor (port #3)

| Code | Automate | Does | Reply |
| --- | --- | --- | --- |
| `11041` | `bed_adj_up` | Runs the motor forward for one pulse (`MOTOR_PULSE_MS` in the sketch); sent again while running, it extends the run to one pulse from then, so the motor stops one pulse after the last command | `BHE: OK`, `BHE: WAIT` or `BHE: COOLDOWN` |
| `11042` | `bed_adj_dwn` | The same, in reverse | `BHE: OK`, `BHE: WAIT` or `BHE: COOLDOWN` |
| `11043` | `bed_adj_stop` | Stops the motor at once; always allowed | `BHE: OK` |
| `11044` | `bed_adj_sts` | The motor's state | `0` idle, `1` forward, `2` reverse |

The motor's protections:

- **Reversing.** The opposite direction sent while the motor runs stops it and answers `BHE: WAIT`. The motor must then rest for the settle time (`MOTOR_SETTLE_MS`) before it will start the other way; the same direction needs no rest.
- **Run budget.** The motor's running time is metered against a budget (`MOTOR_DUTY_BUDGET_MS`), which is also the longest single run: running uses the budget up as fast as the motor runs, and rest earns it back more slowly (`MOTOR_DUTY_REST_RATIO`), which holds the motor to a low duty cycle. With too little budget left for one pulse, a run command answers `BHE: COOLDOWN`.
- **Cooldown.** Using the whole budget stops the motor and locks the run commands out for the cooldown time (`MOTOR_LOCKOUT_MS`), each answered `BHE: COOLDOWN`.
- **Both ways at once.** The two motor lines are never high together.

### Inputs (ports #1 and #2)

General-purpose inputs with no function of their own yet. Each has a pull-up, so it reads `1` with nothing connected and `0` when pulled to ground.

| Code | Pi API route | Reads | Reply |
| --- | --- | --- | --- |
| `11050` | `/api/bed/inputs` | All four inputs | Four digits in the order below, e.g. `1101` |
| `11051` | `/api/bed/inputs/1/tip` | Port #1 tip (D2) | `1` high, `0` low |
| `11052` | `/api/bed/inputs/1/ring` | Port #1 ring (D3) | `1` high, `0` low |
| `11053` | `/api/bed/inputs/2/tip` | Port #2 tip (D5) | `1` high, `0` low |
| `11054` | `/api/bed/inputs/2/ring` | Port #2 ring (D6) | `1` high, `0` low |

### Outputs (port #4)

General-purpose outputs with no function of their own yet. Both start low at power-up and are not saved.

| Output | High | Low | Read state | Toggle |
| --- | --- | --- | --- | --- |
| Port #4 tip (D9) | `11061` | `11062` | `11063` | `11064` |
| Port #4 ring (D10) | `11071` | `11072` | `11073` | `11074` |

High, low and toggle reply `BHE: OK`; read state replies `1` high or `0` low.

On the Pi's API an output's read state is `/api/bed/outputs/4/tip` or `/api/bed/outputs/4/ring`, and `/high`, `/low` or `/toggle` after it sets it, e.g. `/api/bed/outputs/4/ring/toggle`.

The ring's pin has a 10K pull-up on the board, so it sits high from a reset until the sketch starts and drives it low.

## Registers 12, 13, 14: solid colour

| Code | Does | Reply |
| --- | --- | --- |
| `12nnn` | Stages red, `000`–`255`; the strip does not change | `BHE: OK` |
| `13nnn` | Stages green, `000`–`255`; the strip does not change | `BHE: OK` |
| `14nnn` | Stages blue, `000`–`255`, and paints the whole strip with the staged red, green and blue | `BHE: OK` |

Send the three in that order: `12255`, `13136`, `14000` paints the strip orange. Blue painting all three at once means the strip never shows a half-mixed colour, and a repeated command just paints the same colour again. Painting stops any running effect, which fades out first. A value above 255 replies `BHE: ERROR!`.

Automate's `bed_leds_hex_set?value=<RRGGBB>` sends the three for a colour.

## Register 16: brightness

| Code | Automate | Does | Reply |
| --- | --- | --- | --- |
| `16nnn` | `bed_leds_set?value=<n>` | Sets the brightness level, `000`–`255` | `BHE: OK` |

The level is mapped on a curve, so equal steps look like equal changes in brightness, between the dimmest setting (level 0, never fully off) and the power mode's ceiling (level 255). It applies at once to a colour or an effect, running or paused, and is kept for whatever is shown next. It is not saved: after power-up the level is back at the top of its range. A value above 255 replies `BHE: ERROR!`.

## Register 17: strip power mode

| Code | Pi API route | Does | Reply |
| --- | --- | --- | --- |
| `17001` | `/api/bed/leds/power-mode?value=1` | 1x mode: one strip on the output | `BHE: OK` |
| `17002` | `/api/bed/leds/power-mode?value=2` | 2x mode: two strips wired in parallel, showing the same picture | `BHE: OK` |

The mode says how many strips the output drives, and the board works the brightness ceiling out from it, so that the LEDs never draw more than the current limit in all (`maxBrightnessForPowerMode()` in the sketch). It counts every LED of every strip (a strip's length is `NUM_LEDS` in `effects.h`) as showing full white, the most any picture can draw:

| Mode | Counts | Ceiling |
| --- | --- | --- |
| 1x | One strip's LEDs | Full brightness when that many LEDs at full white stay within the limit; otherwise the highest brightness at which they do, rounded down |
| 2x | Two strips' LEDs | Worked out the same way for twice the current, so never above 1x's |

The top brightness level (register 16) gives the ceiling; level 0 always gives the dimmest setting. The mode is saved in the EEPROM, so it survives the board being unplugged, and takes effect on the strip at once. `11024` reads it back. The current limit and the current of one LED are `STRIP_CURRENT_LIMIT_MA` and `LED_FULL_WHITE_CURRENT_MA` in the sketch.

Any other value replies `BHE: ERROR!` and changes nothing. The Pi's route refuses such a value itself, with an error text, and sends nothing.

The mode is 2x (`DEFAULT_POWER_MODE`), the one with the lower ceiling and so safe with either wiring, until one is saved, and whenever the saved setting is missing or does not check out (it is stored as a marker byte, the mode and an inverted copy of it, from `POWER_MODE_EEPROM_ADDRESS` on, and is used only when all three agree and the mode is 1 or 2). A percentage saved by an older sketch, from before the power modes, is not a mode, so it gives 2x as well.

## Bedroom Pi API routes

The commands with a route of their own on the Bedroom Pi (`brpi/config/custom.js`), each a `GET` that sends the one code; every other code goes through `/api/serial/hub?code=<code>`.

| Route | Code |
| --- | --- |
| `/api/bed/leds/effect/stars` | `11008` |
| `/api/bed/leds/effect/aurora` | `11009` |
| `/api/bed/leds/effect/comet` | `11010` |
| `/api/bed/leds/effect/ripples` | `11011` |
| `/api/bed/leds/power-mode` | `11024` |
| `/api/bed/leds/power-mode?value=1` · `?value=2` | `17001` · `17002` |
| `/api/bed/inputs` | `11050` |
| `/api/bed/inputs/1/tip` · `/ring` | `11051` · `11052` |
| `/api/bed/inputs/2/tip` · `/ring` | `11053` · `11054` |
| `/api/bed/outputs/4/tip` · `/high` · `/low` · `/toggle` | `11063` · `11061` · `11062` · `11064` |
| `/api/bed/outputs/4/ring` · `/high` · `/low` · `/toggle` | `11073` · `11071` · `11072` · `11074` |
| `/api/bed/leds/color?value=<RRGGBB>` | `12nnn`, `13nnn`, `14nnn` |

## Everything else

Any other register, and any register 11 value not listed here, replies `BHE: ERROR!`. So does a frame with a wrong prefix or a code that is not five digits.

## Pinout

| Port | Tip | Ring | Use |
| --- | --- | --- | --- |
| #1 | D2 (10K soldered pull-up) | D3 (10K soldered pull-up) | Inputs, `11051` / `11052` |
| #2 | D5 (10K removable pull-up, installed) | D6 (10K removable pull-up, installed) | Inputs, `11053` / `11054` |
| #3 | D8 (10K soldered pull-up) | D7 (10K soldered pull-up) | Bed motor: tip forward, ring reverse |
| #4 | D9 | D10 (10K soldered pull-up) | Outputs, `1106x` / `1107x` |

The WS2812 strip's data line is D11, and D13 (the built-in LED) lights while a command is being received and answered. Pins 0 and 1 are the link to the hub, shared with the USB port on an Uno, so the hub must be unplugged while the board is programmed.
