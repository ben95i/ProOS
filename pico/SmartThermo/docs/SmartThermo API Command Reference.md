# SmartThermo API Command Reference

Oct 22, 2026 · @Ben

SmartThermo is a Pico W thermostat that replaces the Braeburn 2020NC on the single-stage gas furnace and central AC described in the *HVAC Thermostat Control Reference*. Three relays close R to W1, Y1 and G, and a DHT22 measures temperature and humidity. The Pico takes one command per HTTP request on port 4000 and replies with plain text, the same way BathroomLight does.

## Wiring

| Pico W pin | GPIO | Connects to | Contact |
| --- | --- | --- | --- |
| 21 | GP16 | G relay driver | R → G (indoor blower) |
| 22 | GP17 | Y1 relay driver | R → Y1 (compressor contactor) |
| 24 | GP18 | W1 relay driver | R → W1 (furnace heat call) |
| 23 | GND | Relay driver ground | |
| 29 | GP22 | DHT22 data, with a 10 kΩ pull-up to 3V3 | |
| 36 · 28 | 3V3(OUT) · GND | DHT22 power | |

- **The relays must be driven active high.** The firmware drives a pin HIGH to close a contact. Drive each coil through a 2N5551 NPN transistor (or a logic-level MOSFET), with a base resistor, a flyback diode across the coil and a 10 kΩ pull-down on the base or gate. The firmware raises the three relay pins' drive strength above the RP2040's default (`gpio_set_drive_strength` in `thermo.cpp`) so each pin holds its HIGH level while it supplies the base current. An RP2040 pin is an input with its pull-down enabled from reset until the firmware runs, so with this wiring every relay stays open through power-up, a watchdog restart and a firmware upload. Do not use an "active low" relay board: its relays would close while the Pico is held in reset.
- **Why these pins.** The Pico W's Wi-Fi chip uses GP23–25 and GP29, GP26–28 are kept free for the ADC, and GP0–1 are the default debug UART. GP16, GP17 and GP18 sit next to a ground pin (23), and the RP2040 has no boot-strapping pins that could glitch at power-up.
- **Use mechanical relays with dry contacts** rated at least 1 A at 24 VAC, with each common wired to R and each normally-open contact to W1, Y1 or G. Never use a triac or SSR output, and never feed the Pico's own supply into an output. C is never switched. Power the Pico from R–C through an AC-input buck converter to 5 V.
- Wi-Fi network, password and hostname (`SmartThermo`) live in `creds.h`, which git ignores.

### Display

The display is the [Adafruit 1.44" 128x128 TFT](https://www.adafruit.com/product/2088) (ST7735R), on the RP2040's SPI1 bus. It runs on core 0, the core that runs the HTTP server.

| On the screen | What it shows | Updates |
| --- | --- | --- |
| Large number | Room temperature, rounded to whole °F, in the text colour. `--` with no usable reading: sensor starting, locked out or failed. A stale reading stays on screen | Every DHT22 sample |
| Small number | Setpoint, in the text colour | At once |
| Fan icon | White fan on green while G is closed, dim otherwise. On heat in fan auto it stays dim, because the furnace runs its own blower | At once |
| Run icon | White play symbol while the furnace or AC runs: on orange heating, on blue cooling. A dim square otherwise, including while only the blower runs | At once |
| Mode icon | White flame on orange in heat, white snowflake on blue in cool, a dim power symbol while off | At once |

| Display pin | Pico W pin | GPIO | What it does |
| --- | --- | --- | --- |
| Vin | 36 | 3V3(OUT) | Power, shared with the DHT22 |
| GND | 18 | GND | Ground |
| RST | 15 | GP11 | Panel reset |
| D/C | 16 | GP12 | Data or command select |
| TCS | 17 | GP13 | Panel chip select |
| SCK | 19 | GP14 | SPI1 clock |
| SI | 20 | GP15 | SPI1 TX, data to the panel |
| Lite | 14 | GP10 | Backlight PWM |

- **Leave the other display pins unconnected.** SO and CCS are only for the microSD slot, which the firmware doesn't use, and 3.3Vout is an output.
- **Dimming.** The backlight rests at its default level (`DISPLAY_BRIGHTNESS_DEFAULT` in `display.h`), dimmed by PWM on Lite. Levels are how bright it looks, not PWM duty: the firmware puts each level through a gamma curve (`BACKLIGHT_GAMMA` in `display.cpp`), because the eye sees duty as far brighter than it is. Only level 0 is off, and the lowest levels all share the shortest pulse. An accepted change to the setpoint, hvac mode, fan mode or text colour, or a settings reset, fades it up to full (`DISPLAY_BRIGHTNESS_MAX`). It holds there for a while after the latest change (`BACKLIGHT_WAKE_HOLD_MS` in `display.cpp`), then fades back. `?6,0,N~` sets the default level, from 0 (off) up to full, ends any hold and fades straight to it, and `?8,0,6~` reads it. The level isn't saved to EEPROM, so every start comes back at the default. `?12,0,1~` doesn't change it. A new level reaches the log only once it has stopped changing for a moment, and no sooner than a set time after the last such entry (`BACKLIGHT_LOG_SETTLE_MS`, `BACKLIGHT_LOG_INTERVAL_MS` in `SmartThermo.ino`), so dragging a slider costs one entry; a level dragged back to the one last logged writes nothing.
- **Text colour.** `?7,0,N~` sets the temperatures' colour and shows it at once, and `?8,0,7~` reads it. It's saved to EEPROM with the other settings. The number is the colour's place in `DISPLAY_TEXT_COLORS` (`display.h`): 0 white, 1 silver, 2 red, 3 orange, 4 amber, 5 yellow, 6 lime, 7 green, 8 teal, 9 cyan, 10 sky, 11 blue, 12 purple, 13 magenta, 14 pink.
- **Image position.** `DISPLAY_ROTATION` in `display.h` turns the image for how the panel sits in the enclosure, with the DHT22 on the left. `DISPLAY_OFFSET_X` and `DISPLAY_OFFSET_Y` move it in pixels (+X right, +Y down) to centre it in the circular cutout, which shows only part of the panel. Rebuild the firmware after changing them.
- **Why these pins.** They avoid the relays (GP16–18), the DHT22 (GP22), the Wi-Fi chip (GP23–25, GP29), the ADC pins (GP26–28) and the debug UART (GP0–1). The build stops with an error if a display pin in `display.h` is ever set to a relay or DHT22 pin.
- **Don't use the default `SPI` bus.** Its pins are GP16, GP18 and GP19, and starting it would take GP16 (G relay) and GP18 (W1 relay) away from the thermostat.
- **Keep the wires short.** The library clocks the bus fast. If the picture is garbled, shorten the leads and keep them away from the 24 VAC wiring.
- **Font.** The temperatures use Josefin Sans SemiBold, the website's font, from `JosefinSansDigits.h`. To use FreeSansBold instead, which is larger and heavier, set `DISPLAY_FONT` in `display.h` to `DISPLAY_FONT_FREE_SANS_BOLD` and rebuild. Josefin Sans's digits have different widths, so its tens digit moves a little as the units digit changes.
- **Libraries.** Install **Adafruit ST7735 and ST7789 Library** from the Arduino Library Manager, along with the Adafruit GFX and Adafruit BusIO libraries it asks for. The fonts come with Adafruit GFX.
- **Drawing.** The screen is drawn into an image in RAM only as big as the cutout (`DISPLAY_IMAGE_SIZE` in `display.cpp`) and sent to the panel in one piece, only when something on it has changed, so it doesn't flicker.
- The HVAC doesn't depend on the display. The panel never answers the Pico, so a missing or unplugged display changes nothing but the screen.

## Safeguards

Every row marked **Controller** in the reference is enforced in two places. The thermostat logic follows the rules, and a final interlock (`applyInterlocks()`) checks every relay change against them. If the interlock ever overrides a change, that is a firmware bug: it is logged as `ERROR interlock: …`, counted, and shown under `errors:` in the status.

| Rule | What the firmware does | Constant |
| --- | --- | --- |
| W1 and Y1 never together | Both are held open if both are ever requested. Contacts always open before any contact closes, so the two are never closed at the same moment | |
| Y1 never without G | G closes before Y1 and opens after it. The interlock closes G if Y1 is ever requested without it | |
| Compressor minimum off time | Y1 can't close again until the minimum off time has passed since it last opened | `COMPRESSOR_MIN_OFF_MS` |
| Delay after power returns | Power-up counts as heat and cool both just stopping, so neither can start until the power-up delay is over | `POWER_UP_DELAY_MS` |
| Compressor minimum on time | Y1 stays closed for at least its minimum on time, unless the mode is set to off or the sensor fails | `COMPRESSOR_MIN_ON_MS` |
| Furnace minimum on time | W1 stays closed for at least its minimum on time, with the same two exceptions | `FURNACE_MIN_ON_MS` |
| Heat ↔ cool changeover | W1 and Y1 must both be open for the length of the dead band before the other stage can start | `CHANGEOVER_DEAD_BAND_MS` |
| Starts per hour | Each stage has its own limit. A start past the limit waits until the oldest start has left the window the starts are counted over | `HEAT_STARTS_PER_HOUR_MAX`, `COOL_STARTS_PER_HOUR_MAX`, `CYCLE_WINDOW_MS` |
| Blower run-on after cool | With fan auto, G stays closed for the run-on after a cool cycle ends normally. Off and a failed sensor skip the run-on | `COOL_FAN_RUN_ON_MS` |
| Blower on heat | With fan auto, G stays open on heat: the furnace starts and stops its own blower | |
| Relays open on boot | All three relays are open before anything else runs. The saved mode is restored, and the timers above still apply | |
| Relays open on a crash | The RP2040 hardware watchdog restarts the Pico if the HVAC core or the network core stops for longer than its limit. The restart resets every pin, which opens every relay, and the status then reports `watchdog restart` (see *Safe mode* for repeated restarts) | `WATCHDOG_TIMEOUT_MS`, `CORE0_STALL_LIMIT_MS` |
| Run limits | W1 and Y1 stop and rest after running with no temperature response for a set time, or at a hard cap on one run (see *Run limits*). This goes beyond the reference, which has no maximum run time | See *Run limits* |
| Sensor not readable at startup | Every relay stays open (startup lockout) until the sensor reads; in heat mode, the heat fallback starts once the sensor counts as failed | `DHT_STARTUP_TIMEOUT_MS` |
| Sensor stale | Nothing starts, and a running cycle stops after its minimum on time (see *Sensor failures*) | `DHT_STALE_MS` |
| Sensor failed | Heat runs its fallback, a fixed part of the time; cool mode is switched off (see *Sensor failures*) | `DHT_FAILED_MS` |

The constants are in `thermo.cpp`, apart from `POWER_UP_DELAY_MS` (`thermo.h`) and the watchdog's two (`wdog.h`); *Timing summary* lists them all. The times and counts the HVAC system itself requires are in the *HVAC Thermostat Control Reference*.

## Wi-Fi

The HVAC doesn't depend on Wi-Fi: it keeps heating and cooling with no connection, from boot on. Wi-Fi is only needed to change settings and read the status.

- **Two cores.** Core 1 reads the sensor, runs the thermostat, drives the relays and feeds the watchdog. Core 0 runs Wi-Fi, the HTTP server and the EEPROM saves. A Wi-Fi attempt normally pauses core 0 only briefly, because `WiFi.beginNoBlock()` returns once the join is issued and the join and DHCP finish in the background (`WiFi.begin()` would hold it while it waits for an address). The library's wait has no firm limit if the join can't settle; the watchdog covers that. The HVAC on core 1 carries on meanwhile. One lock (`stateMutex`) guards everything both cores touch: settings, thermostat state, relays and the log. It is never held across a call to the Wi-Fi chip.
- **After boot.** If Wi-Fi hasn't connected, it's retried at a short interval until it does, for a limited window after boot (`WIFI_STARTUP_RETRY_INTERVAL_MS`, `WIFI_STARTUP_WINDOW_MS` in `SmartThermo.ino`). A first join can fail with the access point up, as seen after pulling the power. Only the first retry is logged, and these attempts don't count towards the reconnect attempts below. Once the window is over the attempts below take over. Each attempt also pauses screen updates and the backlight fade while it runs, since they run on core 0.
- **Reconnecting.** A lost connection is logged as an error and retried at once, then at a set interval, up to a set number of attempts (`WIFI_RETRY_INTERVAL_MS`, `WIFI_RECONNECT_ATTEMPTS_MAX`). The connection coming back at any point clears the count.
- **Restart.** If every attempt fails, the Pico restarts, but only once W1 and Y1 are both open, the blower run-on after cooling is over, and no setting is waiting for its EEPROM write. A heat or cool cycle already running finishes first, including its minimum on time. Waiting out the run-on keeps the blower from stopping while the coil is still cold. A fan-only run (fan on) doesn't hold the restart up. While a cycle holds it up, Wi-Fi is still retried at the reconnect interval, and the connection coming back cancels the restart. After the restart all relays start open and the power-up delay applies. The log is cleared by the restart, so the next boot logs `ERROR SmartThermo restarted: Wi-Fi not reconnected after N attempts`, and the status shows `after Wi-Fi restart` until the next power-up.
- **During a long outage** the Pico restarts over and over, each time after the quick attempts that follow boot and then every reconnect attempt, or later if a cycle is running. Each restart adds the power-up delay before heat or cool can start, and the start counts per hour start again from zero.

## Run limits

These keep W1 and Y1 from running too long, whatever asks for them. Stops happen on the firmware's relay outputs, so a welded relay contact isn't covered, and there is no limit on total run time across many shorter cycles. The constants named below are in `thermo.cpp`.

| Limit | When | What happens |
| --- | --- | --- |
| No response | W1 or Y1 runs for its response window, heat's and cool's each their own, without the room moving the right way by the least change that counts, on fresh readings (`HEAT_RESPONSE_WINDOW_MS`, `COOL_RESPONSE_WINDOW_MS`, `RESPONSE_MIN_CHANGE_TENTHS_F`) | The stage opens, cooling with its blower run-on, and both stages rest (`RUN_LIMIT_REST_MS`). The alarm stays in the status until the room responds to a later run or a mode is set |
| Hard cap | W1 or Y1 reaches the longest one run may last, even while the room is improving (`HEAT_MAX_RUN_MS`, `COOL_MAX_RUN_MS`) | The same stop and rest |
| Frozen reading | Enough no-response stops in a row (`FROZEN_READING_STOPS`), with the reading not moving by that least change at any point since the first | **Heat:** the heat fallback once the rest ends (see *Sensor failures*), until the reading moves by that much. **Cool:** switched to off at once, with no run-on and saved, with the `cool was switched off by a sensor failure` error, until a mode is set |

- After a rest the call runs again as normal. A working sensor shows the room drifting, which resets the frozen-reading count, so a furnace lockout, a tripped AC breaker or equipment that can't keep up repeats its run and rest with the alarm showing, and never reaches the frozen-reading step.
- On a reading stuck calling for more, the equipment runs only its no-response runs, each followed by its rest, until the frozen-reading step; from then heat runs only its fallback and cool is off.
- Equipment that really can't keep up in extreme weather is limited to its run and rest pattern. A cold or hot room during a rest is the cost of the limit.
- Setting any hvac mode ends a rest, the frozen-reading count, the fallback and the alarm. A stage's hard cap still counts from when it closed.
- A restart clears the rest, the run timers and the count, but it also opens the relays and adds the power-up delay. A cool shut-off is saved and survives it.
- A call waiting out the rest shows `call waiting: run limit rest, Ns left`. The log shows `ERROR heat: no temperature response for Ns, resting Ns` or `ERROR heat: run limit of Ns reached, resting Ns`.

## Safe mode

Every watchdog restart starts the power-up delay again, so a fault that hung core 0 soon after every boot could keep the HVAC from ever starting. Watchdog restarts in a row are counted in a watchdog scratch register for this.

- **Entering.** Once enough watchdog restarts have come in a row (`SAFE_MODE_RESTART_COUNT` in `wdog.h`), the Pico boots into safe mode, logged as `ERROR safe mode: N watchdog restarts in a row, no Wi-Fi for Ns`.
- **In safe mode** the thermostat, the relays with every rule above, the sensor and the display run as usual, with the saved settings. Nothing starts Wi-Fi or the API or touches the Wi-Fi chip, so the thermostat can't be reached. A stall on core 0 no longer restarts the Pico; a stall on core 1 still does.
- **Leaving.** Once its time without networking is up, counted from boot (`SAFE_MODE_NETWORK_RETRY_MS` in `SmartThermo.ino`), it starts Wi-Fi and the API without a restart, logging `safe mode: trying Wi-Fi again`, and watches core 0 again. A further stall comes straight back to safe mode, with the count kept.
- **The count** clears once Wi-Fi and the API have run steadily for long enough (`RESTART_COUNT_STABLE_MS`). A power cut or any restart other than the watchdog's also clears it.

The status shows the count on its `last start was a watchdog restart (firmware stalled), N in a row` line.

## Temperature control

- The setpoint is a whole number of degrees Fahrenheit, within the range the thermostat accepts (`SETPOINT_MIN_F` to `SETPOINT_MAX_F` in `SmartThermo.ino`).
- The differential is centred on the setpoint. Heat comes on once the room is half the differential below the setpoint and goes off half of it above; cooling comes on half of it above the setpoint and goes off half of it below. The differential is set by `TEMPERATURE_SWING_TENTHS_F` in `thermo.cpp`.
- The DHT22 is read at a fixed interval (`DHT_READ_INTERVAL_MS` in `thermo.cpp`). Each reading is checked against its checksum and the sensor's own measuring range, and must then be believable:
    - It must be possible indoors, in temperature and in humidity (the `DHT_PLAUSIBLE_…` constants). This also rejects an all-zero frame, which passes its checksum.
    - A reading further from the last accepted one than the jump limit (`DHT_JUMP_LIMIT_TENTHS_F`) counts only once the next reading agrees with it. One bad frame can't start or stop the equipment, and a real change is accepted one reading later.
    - A rejected reading counts as a failed read, so a sensor that keeps sending them goes stale and then failed.

## Sensor failures

Each sensor state is reported by `?2,0,2~` and the one-line status, shown under `errors:` in the full status, and logged as an `ERROR` line when the sensor enters it.

| State | `?2,0,2~` | When | What the HVAC does |
| --- | --- | --- | --- |
| ok | `0` | The last valid reading is newer than the stale time (`DHT_STALE_MS`) | Normal control |
| starting | `1` | No reading yet, and the startup timeout (`DHT_STARTUP_TIMEOUT_MS`) hasn't passed since boot | Heat and cool wait; the fan follows its mode |
| startup lockout | `2` | No reading since boot, once the startup timeout has passed | **Locked out: every relay open**, fan included. The lockout clears on the sensor's first valid reading, and normal control (with its timers) starts from there. In heat mode it becomes failed once the failed time has passed since boot; in off and cool it lasts until the sensor reads |
| stale | `3` | No valid reading for longer than the stale time, but not yet the failed time | **Heat and cool paused:** nothing starts (the status shows `call waiting: sensor stale`), and a running furnace or compressor stops once its minimum on time is over, cooling with its blower run-on. The equipment never runs on an old reading |
| failed | `4` | No valid reading for longer than the failed time (`DHT_FAILED_MS`), or in heat mode none since boot for that long | **Heat mode:** W1 runs the heat fallback, a fixed part of the time: on for a set time at the start of every period (`HEAT_FALLBACK_ON_MS`, `HEAT_FALLBACK_PERIOD_MS`), counted from the failure, with no time limit; the setpoint isn't used. **Cool mode:** switched to off at once (Y1 and G open, no run-on). The change is saved, and setting cool again is refused with 400 ERR until the sensor reads. **Off:** stays off |

- The times above are constants in `thermo.cpp`.
- The fan mode works as usual in the stale and failed states (fan on keeps G closed).
- Every safeguard still applies to the heat fallback: the furnace minimum on time, starts per hour and the dead band.
- As soon as the sensor gives a valid reading again, the state returns to ok and heat goes back to normal control. Cool mode doesn't come back on its own: set it again. Until any hvac mode is set, the status shows `cool was switched off by a sensor failure` under `errors:`, also after a restart.
- With heat mode saved, a dead sensor followed by a restart gives the startup lockout until the sensor counts as failed, then the heat fallback. So a dead sensor can't leave the house with no heat, but the furnace does run with no feedback, in mild weather too, until someone notices the fault.
- Temperature and humidity replies are `NA` while there is no usable reading (starting, startup lockout, failed). While stale they give the last good reading.
- A failed read is logged when it follows a good one, and each state change is logged once, so a missing sensor doesn't flood the log.

## Modes

| Mode | Set with | W1 | Y1 | G |
| --- | --- | --- | --- | --- |
| 0 · off | `?4,0,0~` | open | open | closed only with fan on (fan only) |
| 1 · heat | `?4,0,1~` | closed while heat is called | open | fan on: closed. Fan auto: open (the furnace runs its own blower) |
| 2 · cool | `?4,0,2~` | open | closed while cooling is called | closed while cooling, plus the blower run-on with fan auto. Fan on: always closed |

| Fan mode | Set with | G |
| --- | --- | --- |
| 0 · auto | `?5,0,0~` | Closed only while cooling and for the blower run-on after it |
| 1 · on | `?5,0,1~` | Always closed, in every hvac mode, apart from the sensor startup lockout |

- Setting the mode to off opens W1 and Y1 at once, ignoring the minimum on times. This is the safety stop the reference allows.
- Switching straight between heat and cool lets the running stage finish its minimum on time, then waits out the changeover dead band before the other stage starts.
- Changes take effect in the next pass of the HVAC core, a moment after the reply (the pause between passes is `CORE1_LOOP_PAUSE_MS` in `SmartThermo.ino`).

## Request format

Every request is an HTTP GET whose URL carries one command framed as `?<command>,<unused>,<value>~`, exactly as on BathroomLight.

- The node API's `callPico(target, arg1, arg2)` sends `http://<target>:4000/api?<arg1>,,<arg2>~`. The firmware ignores the path and the middle field.
- The command and the value must each be a whole number of 1 to 4 digits. A value left out, anything that isn't a digit or a longer number is rejected with 400 ERR, and nothing changes.
- Multi-line replies (commands 9 and 10) come back from `callPico()` with their lines run together, so read them with curl or a browser.
- One client is served at a time. A client that stops sending for too long, or takes too long in total, is dropped without a reply, so no client can hold the server up (`HTTP_CLIENT_TIMEOUT_MS` in `http.cpp`, `HTTP_REQUEST_DEADLINE_MS` in `http.h`).

| Status and body | When |
| --- | --- |
| 200 OK + a number or text | The command ran; the body is its result |
| 200 OK + `0` | Unknown command number |
| 400 Bad Request + `ERR` | No complete `?…~` frame, fewer than 2 commas, a command or value that isn't a whole number of 1 to 4 digits, an unknown reading, or a value out of range; nothing changes |
| No reply | The request didn't arrive within the time limits above |

## Commands

| Request | Value | What it does | Reply |
| --- | --- | --- | --- |
| `?2,0,0~` | — | Reads the temperature the thermostat controls on | °F with one decimal, e.g. `71.3` (the last reading while stale), or `NA` |
| `?2,0,1~` | — | Reads the humidity | % with one decimal, e.g. `45.2`, or `NA` |
| `?2,0,2~` | — | Reads the sensor state | `0` ok, `1` starting, `2` startup lockout, `3` stale, `4` failed |
| `?2,0,3~` | — | Reads the relays | `W1~Y1~G`, 1 = closed, e.g. `0~1~1` while cooling |
| `?2,0,4~` | — | Reads what the equipment is doing | `0` idle, `1` heating, `2` cooling, `3` fan only |
| `?3,0,N~` | whole °F, within the setpoint's range | Sets the setpoint | the new setpoint |
| `?4,0,N~` | 0, 1 or 2 | Sets the hvac mode: 0 off, 1 heat, 2 cool. Cool is refused while the sensor has failed | the new mode, or 400 ERR |
| `?5,0,N~` | 0 or 1 | Sets the fan mode: 0 auto, 1 on | the new fan mode |
| `?6,0,N~` | a level, 0 = off up to full | Sets the display backlight's default level (see Display). Not saved to EEPROM | the new level |
| `?7,0,N~` | a colour's number | Sets the display's text colour (see Display). Saved to EEPROM | the new colour |
| `?8,0,0~` | — | Reads all settings | `mode~fan~setpoint`, e.g. `1~0~70` |
| `?8,0,N~` | 3, 4, 5, 6 or 7 | Reads the value that command N sets | the value |
| `?9,0,N~` | 0 = all, N = newest N | Reads the rolling log | log lines |
| `?10,0,0~` | 0 | Full status, including every current error | status text |
| `?11,0,0~` | 0 | One-line status, for a client that reads everything in one request | `mode~fan~setpoint~temperature~humidity~sensor~W1~Y1~G~running` |
| `?12,0,1~` | 1 only | Resets every setting to its default | `mode~fan~setpoint` after the reset, as `?8,0,0~` gives it |

Example `?11,0,0~` reply while heating: `1~0~70~69.4~41.0~0~1~0~0~1`, meaning heat mode, fan auto, setpoint 70 °F, 69.4 °F, 41.0 % humidity, sensor ok, W1 closed, Y1 and G open, heating. With the sensor failed and heat on its fallback it reads `1~0~70~NA~NA~4~1~0~0~1`.

## Settings and EEPROM

| Setting | Set | Read | Values | Default |
| --- | --- | --- | --- | --- |
| hvac mode | `?4,0,N~` | `?8,0,4~` | 0 off, 1 heat, 2 cool | `HVAC_MODE_DEFAULT` |
| fan mode | `?5,0,N~` | `?8,0,5~` | 0 auto, 1 on | `FAN_MODE_DEFAULT` |
| setpoint (°F) | `?3,0,N~` | `?8,0,3~` | whole degrees, `SETPOINT_MIN_F` to `SETPOINT_MAX_F` | `SETPOINT_DEFAULT_F` |
| text colour | `?7,0,N~` | `?8,0,7~` | a place in `DISPLAY_TEXT_COLORS` (see Display) | `DISPLAY_TEXT_COLOR_DEFAULT` |

- The setpoint's range and the defaults are constants in `SmartThermo.ino`; the text colours and their default are in `display.h`.
- All four settings are stored in EEPROM and restored after a power cut, so the thermostat comes back in the same mode, subject to the power-up delay and the sensor's first reading.
- **Writes are kept apart** by a minimum time between them (`SETTINGS_SAVE_INTERVAL_MS` in `SmartThermo.ino`), to limit flash wear. Boot counts as a write, so the first save comes no sooner than that after power-up. Several changes in one window cost one write, and nothing is written if a setting is changed back. A power cut before the write loses the pending change; meanwhile the status shows `EEPROM: pending, writes in Ns`.
- **Upgrading:** as on BathroomLight, settings are never carried over to new firmware. The first boot after an upload wipes the EEPROM and starts from the defaults, so heat and cool are off, and the log shows `no settings from this firmware: EEPROM wiped, using defaults (off)`. Set the mode again after every upload.

## Status reply

`?10,0,0~` returns the live status. A sample from heat mode, 4 minutes into a cycle:

```text
temperature:         69.6 F
humidity:            41.0 %
sensor:              ok, last reading 2s ago, 1440 ok, 3 failed
hvac mode:           1 (heat)
fan mode:            0 (auto)
setpoint:            70 F (heat on at 69.5 F, off at 70.5 F)
text color:          0 (white)
EEPROM:              saved
running:             heating
relays:              W1 closed, Y1 open, G open
heat:                on 241s
cool:                off 7200s
compressor:          ready
starts last hour:    heat 2 of N, cool 0 of N
Wi-Fi:               connected, IP 192.168.1.22, RSSI -58 dBm
uptime:              +0d 02:00:41, after power-up or reset
errors:              none
```

| Line | Meaning |
| --- | --- |
| temperature | The control temperature, `(last reading)` while stale, or `NA` |
| sensor | The sensor state, the age of the last valid reading and the read counters. While reads fail, a `last read:` line gives the failure (`no response`, `data timeout`, `bad checksum`, `reading out of range`, `implausible reading`, `unconfirmed jump`) and how many failed in a row |
| setpoint | The setpoint and the temperatures the current mode switches at, or `not used` while heat runs its fallback |
| heat · cool | `on Ns` with any minimum on time still to run, `off Ns`, or `off Ns, call waiting: <reason>, Ns left` |
| compressor | `running`, `off-time lockout, Ns left` or `ready` |
| starts last hour | Each stage's starts within the window they are counted over, against its limit (the `N`s above) |
| Wi-Fi | Connected, or how long it has been down and the reconnect attempt, or a pending restart |
| uptime | Time since boot, and whether the last start was a watchdog restart or a Wi-Fi restart |
| errors | `none`, or one line per current error: startup lockout, sensor stale (with the time until it counts as failed), sensor failed (with what heat or cool is doing), cool switched off by a sensor failure, no temperature response, a run limit rest, a frozen reading, Wi-Fi not connected, interlock overrides, watchdog restart, Wi-Fi restart |

Reasons a call can wait: `sensor lockout`, `power-up delay`, `sensor starting`, `heat/cool dead band`, `compressor off time`, `starts per hour limit`, `run limit rest`.

The `errors:` section with the sensor failed in heat mode:

```text
errors:
  DHT22 failed, no reading for 912s (no response)
  heat running N% fallback until the sensor reads again
```

## Log

`?9,0,0~` returns the rolling log: the newest entries, as many as the log holds (`LOG_CAPACITY` in `SmartThermo.ino`), oldest first, each stamped with the uptime (`?9,0,N~` returns the newest N). Every setting change, relay change, wait, sensor change, Wi-Fi change and EEPROM write is logged, and errors start with `ERROR`. Sample, ending with the sensor failing in cool mode:

```text
+0d 00:00:00  SmartThermo started, relays open
+0d 00:00:00  settings restored: mode cool, fan auto, setpoint 72 F
+0d 00:00:00  heat and cool wait Ns after power-up
+0d 00:00:00  connecting to Wi-Fi HomeNet
+0d 00:00:03  Wi-Fi connected, IP 192.168.1.22, RSSI -58 dBm
+0d 00:00:03  DHT22 reading: 74.1 F, 52.0 %
+0d 00:00:03  cool call waiting: power-up delay, Ns left
+0d 00:05:00  cool on (G, Y1 closed): 74.0 F, setpoint 72 F
+0d 00:21:12  cool off (Y1 opened) after 972s: setpoint reached, 71.5 F
+0d 00:22:12  fan off (G opened): fan auto, idle
+0d 01:40:05  DHT22 read failed: no response
+0d 01:41:00  ERROR DHT22 no reading for Ns (no response), heat/cool paused
+0d 01:50:00  ERROR DHT22 failed, no reading for Ns (no response)
+0d 01:50:00  ERROR DHT22 failed: cool mode switched off
```

Wi-Fi dropping for good, while heating:

```text
+0d 03:10:01  ERROR Wi-Fi connection lost, HVAC keeps running
+0d 03:10:01  Wi-Fi reconnect attempt 1 of N
+0d 03:12:01  Wi-Fi reconnect attempt 2 of N
  …
+0d 03:28:01  Wi-Fi reconnect attempt N of N
+0d 03:30:01  ERROR Wi-Fi not back after N attempts: restart once heat and cool are off
+0d 03:30:01  Wi-Fi restart waiting for heat/cool, blower run-on and EEPROM write
+0d 03:34:12  heat off (W1 opened) after 498s: setpoint reached, 70.6 F
+0d 03:34:12  restarting: Wi-Fi not reconnected
```

A sensor that never reads after boot logs `ERROR DHT22 not readable at startup (no response): HVAC locked out`, and `DHT22 reading: …, startup lockout cleared` once it does. In heat mode it logs `ERROR DHT22 failed, no reading for Ns (no response)` once the sensor counts as failed, as the heat fallback starts.

## Examples

```bash
# modes and setpoint
curl "http://SmartThermo.home:4000/?4,0,1~"    # heat
curl "http://SmartThermo.home:4000/?4,0,2~"    # cool
curl "http://SmartThermo.home:4000/?4,0,0~"    # off
curl "http://SmartThermo.home:4000/?3,0,71~"   # setpoint 71 F
curl "http://SmartThermo.home:4000/?5,0,1~"    # fan on

# readings and diagnostics
curl "http://SmartThermo.home:4000/?11,0,0~"   # one-line status
curl "http://SmartThermo.home:4000/?10,0,0~"   # full status and errors
curl "http://SmartThermo.home:4000/?9,0,20~"   # newest 20 log lines
```

From the node API: `callPico('SmartThermo', 4, 1)` switches to heat and returns `1`, and `callPico('SmartThermo', 11)` returns the one-line status.

## Timing summary

The times, counts and thresholds above are named constants in the firmware. The table says what each is for and where it is.

| Item | Constant | File |
| --- | --- | --- |
| Power-up delay before heat or cool can start | `POWER_UP_DELAY_MS` | `thermo.h` |
| Compressor minimum off and on times | `COMPRESSOR_MIN_OFF_MS`, `COMPRESSOR_MIN_ON_MS` | `thermo.cpp` |
| Furnace minimum on time | `FURNACE_MIN_ON_MS` | `thermo.cpp` |
| Heat ↔ cool dead band | `CHANGEOVER_DEAD_BAND_MS` | `thermo.cpp` |
| Blower run-on after cool | `COOL_FAN_RUN_ON_MS` | `thermo.cpp` |
| Starts per hour for heat and cool, and the window they are counted over | `HEAT_STARTS_PER_HOUR_MAX`, `COOL_STARTS_PER_HOUR_MAX`, `CYCLE_WINDOW_MS` | `thermo.cpp` |
| Differential, centred on the setpoint | `TEMPERATURE_SWING_TENTHS_F` | `thermo.cpp` |
| Sensor read interval, and the time without a reading that makes it stale and failed | `DHT_READ_INTERVAL_MS`, `DHT_STALE_MS`, `DHT_FAILED_MS` | `thermo.cpp` |
| Time with no reading after boot before the startup lockout | `DHT_STARTUP_TIMEOUT_MS` | `thermo.cpp` |
| Believable reading: the indoor temperature and humidity limits, and the jump that must repeat | `DHT_PLAUSIBLE_MIN_TENTHS_F`, `DHT_PLAUSIBLE_MAX_TENTHS_F`, `DHT_PLAUSIBLE_MIN_HUMIDITY_TENTHS`, `DHT_JUMP_LIMIT_TENTHS_F` | `thermo.cpp` |
| No temperature response: the least change that counts, and heat's and cool's windows for it | `RESPONSE_MIN_CHANGE_TENTHS_F`, `HEAT_RESPONSE_WINDOW_MS`, `COOL_RESPONSE_WINDOW_MS` | `thermo.cpp` |
| Hard cap on one heat or cool run | `HEAT_MAX_RUN_MS`, `COOL_MAX_RUN_MS` | `thermo.cpp` |
| Rest after a run limit | `RUN_LIMIT_REST_MS` | `thermo.cpp` |
| Frozen reading: the no-response stops in a row that end in it | `FROZEN_READING_STOPS` | `thermo.cpp` |
| Heat fallback: the on time at the start of each period | `HEAT_FALLBACK_ON_MS`, `HEAT_FALLBACK_PERIOD_MS` | `thermo.cpp` |
| Watchdog: how long the HVAC core and the network core may stop | `WATCHDOG_TIMEOUT_MS`, `CORE0_STALL_LIMIT_MS` | `wdog.h` |
| Safe mode: the watchdog restarts in a row that start it, how long it goes without networking, and how long networking must run before the count clears | `SAFE_MODE_RESTART_COUNT`, `SAFE_MODE_NETWORK_RETRY_MS`, `RESTART_COUNT_STABLE_MS` | `wdog.h` (the first), `SmartThermo.ino` |
| Wi-Fi after boot: the quick retry interval and how long the quick retries go on | `WIFI_STARTUP_RETRY_INTERVAL_MS`, `WIFI_STARTUP_WINDOW_MS` | `SmartThermo.ino` |
| Wi-Fi reconnect: the retry interval and the attempts before the restart when idle | `WIFI_RETRY_INTERVAL_MS`, `WIFI_RECONNECT_ATTEMPTS_MAX` | `SmartThermo.ino` |
| Least time between EEPROM writes | `SETTINGS_SAVE_INTERVAL_MS` | `SmartThermo.ino` |
| On-board LED: lit during start-up, then a short blink per command | `ACTIVITY_LED_BLINK_MS` | `SmartThermo.ino` |

The timers run on the RP2040's 64-bit microsecond clock, so they never wrap. `millis()` wraps after 49.7 days.

## Source files

| File | Holds |
| --- | --- |
| `SmartThermo.ino` | The API routes (`runCommand()` and the command handlers), settings and EEPROM, Wi-Fi and the Wi-Fi restart, the rolling log, the status reply, `setup()` / `loop()` (core 0) and `setup1()` / `loop1()` (core 1) |
| `common.h` | Constants, the `Settings` block and the helpers (time, log, `stateMutex`) that the modules use from `SmartThermo.ino` |
| `http.cpp` · `http.h` | The HTTP server on port 4000, the `?<command>,<unused>,<value>~` decoder and the reply buffers; the decoder passes each command to the handler given to `startHttpServer()` |
| `thermo.cpp` · `thermo.h` | The DHT22 sensor, the thermostat decisions, the relays and their interlocks, and the thermostat's sections of the status; the relay and sensor GPIO pins are in `thermo.h` |
| `wdog.cpp` · `wdog.h` | The hardware watchdog, core 0's heartbeat and the restart cause kept across a restart |
| `display.cpp` · `display.h` · `JosefinSansDigits.h` | The TFT display on SPI1, its thermostat screen and its backlight PWM, started from `setup()` and updated from `loop()` on core 0; its GPIO pins, font choice and image position are in `display.h`, its layout, colours and icons in `display.cpp`, its default font's digits in `JosefinSansDigits.h` |
| `creds.h` | Wi-Fi network, password and hostname (git-ignored) |
| `test/` | Host test suite: runs `thermo.cpp`, `SmartThermo.ino` and `wdog.cpp` on simulated hardware with `g++` (no Arduino tools). Run `test/run_tests.sh`; see `test/README.md` |
