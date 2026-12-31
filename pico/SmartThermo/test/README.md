# SmartThermo host tests

Runs the real firmware (`thermo.cpp`, `SmartThermo.ino`, `wdog.cpp`) on a PC against simulated hardware, a simulated house and simulated weather. You only need `g++` (or `clang++`) on Linux or macOS. No Arduino tools or Pico are needed.

```bash
test/run_tests.sh
```

The script builds `test/build/thermo_test` and runs it. Any options are passed through, for example:

```bash
test/run_tests.sh --scenario seasons --season winter --days 14
```

It exits with 0 when every run passed and 1 otherwise.

## What runs

| Run | What it does |
| --- | --- |
| `units` | Unit tests of thermo.cpp's own functions:<br>• the pins and timers against the HVAC reference<br>• DHT22 decoding: the datasheet example, negative temperatures, the range limits and the checksum<br>• the DHT22 bit-banged read over a simulated data line, with every line fault<br>• the plausibility and jump checks on readings<br>• the read schedule<br>• the sensor states and their log lines<br>• the run limits<br>• the heat fallback's timing<br>• the switching temperatures either side of the setpoint<br>• every start blocker<br>• the starts-per-hour history<br>• the final interlock<br>• the relay pins' drive strength and switching order<br>• the fan decision<br>• the safety stops<br>• the status text<br>• the names |
| `startup` | Power-up: relays open, EEPROM defaults, the power-up delay, the first heat call |
| `api-selections` | Every API command with every valid value and a set of invalid ones, checking each reply. Then:<br>• heat → cool → heat inside the minimum on times<br>• dead band and compressor off time<br>• off inside a minimum on time<br>• fan only<br>• reset to defaults |
| `fan-cool` · `fan-heat` | Fan auto and fan on while cooling, while heating and with the mode off. Checks the blower run-on after cooling |
| `sensor-missing` | DHT22 unplugged at power-up: startup lockout with every relay open while the mode is off, the heat fallback once heat is set and the sensor counts as failed, cleared when it is plugged in |
| `sensor-dead-restart` | The DHT22 dies, then a power cut with heat saved: locked out until the sensor counts as failed, then the heat fallback |
| `sensor-intermittent` | A share of the DHT22 frames fail all day; single failures never make the sensor stale |
| `sensor-stale` | Short DHT22 dropouts while cooling: going stale stops the compressor (with its run-on) and holds new starts until a fresh reading arrives |
| `sensor-fail-heat` | DHT22 dead for a long spell in heat: going stale stops the furnace, counting as failed starts the heat fallback, whose duty is measured, and cool mode is refused |
| `sensor-fail-cool` | DHT22 dies early in a compressor run: the compressor is held to its minimum on time, then stops with its run-on. When the sensor counts as failed, cool is switched off and saved, and refused until it reads again. The status keeps the error after the sensor recovers, until the mode is set |
| `sensor-bad-data` | Each DHT22 failure kind in turn (data timeout, bad checksum, out of range, shorted line), then a long spell of garbage |
| `sensor-spike` | Valid but wrong single readings are rejected, so none starts or stops the furnace |
| `run-limit-heat-frozen` | The reading freezes low in heat: no-response runs with their rests, the heat fallback after the last of them, normal control once the reading moves |
| `run-limit-cool-frozen` | The reading freezes high in cool: no-response runs with their rests and blower run-ons, cool off and saved after the last of them, setting a mode clears it |
| `run-limit-lockout` | A furnace lockout: no-response runs with their rests and the alarm, never counted as a frozen reading |
| `power-loss` · `power-blip-cool` | Power cuts while heating and while the compressor runs: settings restored, power-up delay, compressor protection |
| `power-loss-unsaved` | Power lost while a change still waits for its EEPROM write: the last saved settings come back |
| `eeprom-corrupt` · `eeprom-write-fail` | Settings from another firmware build, flash bit rot, failed flash writes |
| `wifi-restart-wait` | The access point returns while a long furnace run holds the restart up: the retries continue, Wi-Fi returns and the restart is cancelled |
| `wifi-startup` | A first join that fails after a power cut: the quick retries of the window after boot, then the slower reconnect retries, none of the quick ones counted or logged after the first |
| `wifi-short` · `wifi-restart` | Wi-Fi outages:<br>• the HVAC keeps running<br>• reconnect attempts at their interval<br>• once every attempt has failed, the restart waits until heat and cool are off |
| `watchdog-core0` · `watchdog-core1` | Each core hangs: the watchdog restarts the Pico, with the relays open |
| `watchdog-loop` | Core 0 hangs after every boot: safe mode once enough restarts have come in a row, the furnace runs, a further hang restarts nothing, networking returns when safe mode's time is up and the count clears once it has run steadily |
| `short-cycle-cool` · `short-cycle-heat` | The setpoint flips to and fro far faster than the equipment may cycle: the minimum on/off times and starts-per-hour limits hold |
| `extreme-cold` · `heat-wave` | Days of polar vortex or heat wave |
| `season-<season>` | `--days` of the season with a household schedule driven through the API: setbacks and a fan schedule. Spring and fall switch heat, off and cool every day |
| `season-faults-<season>` | The same, plus random realistic faults every day:<br>• sensor dropouts and noise<br>• Wi-Fi outages<br>• power cuts<br>• core hangs<br>• flash write errors<br>• wrong readings |

`--list` prints the same list.

## Safety rules checked on every run, all the time

These are checked on the GPIO pins themselves (what the equipment would see), on every relay change and after every pass of the control loop. They are written from the HVAC reference with their own constants (the `SPEC_…` ones in `sim_world.h` and `sim_checks.cpp`), not taken from thermo.cpp:

- W1 and Y1 are never closed together.
- G closes before Y1, Y1 opens before G, and G runs on for the blower run-on after a normal cool stop.
- A contact closes only on a pin set to the raised drive strength the 2N5551 driver's base needs.
- **Compressor (Y1):**
  - stays off for its minimum off time, also across restarts and power loss
  - waits out the dead band after heat, and the power-up delay after boot
  - closes only in cool mode, on a fresh reading (never while stale)
  - starts no more often than its starts-per-hour limit
  - runs for at least its minimum on time unless switched off or the sensor failed
  - runs no longer than its hard cap in one run
- **Furnace (W1):**
  - waits out the dead band after cooling, and the power-up delay after boot
  - closes only in heat mode, on a fresh reading or the failed-sensor fallback (never while stale)
  - starts no more often than its starts-per-hour limit
  - runs for at least its minimum on time unless switched off
  - runs no longer than its hard cap in one run
- During the startup lockout every relay is open. In heat mode the lockout ends in the failed-sensor fallback once the sensor counts as failed. While the sensor is stale, a running furnace or compressor stops once its minimum on time is over. With a failed sensor, Y1 is open and cool mode is off.
- **Fan:**
  - mode off: W1 and Y1 open
  - fan on: G closed
  - fan auto: G open with heat and when idle
- The firmware's relay state matches the pins. The core mutex is released and interrupts are back on after every pass, and interrupts are never held off for longer than the limit that leaves room for a DHT22 read (`SPEC_MAX_INTERRUPTS_OFF_US`). The final interlock never has to override the thermostat logic.
- EEPROM writes keep their least time apart (`SPEC_EEPROM_MIN_INTERVAL_US`). Boot counts as a write.
- **Comfort (normal runs):** the room never strays past the setpoint by more than the comfort band while the furnace or compressor sits idle (`COMFORT_BAND_F`). This is checked once settings, restarts and the sensor have been steady for a while (`COMFORT_SETTLE_US`).

Scenarios add their own expectations on the API replies, relays, firmware log, EEPROM flash and restarts.

## Options

`--help` prints every option with its default.

| Option | |
| --- | --- |
| `--scenario NAMES` | Comma-separated: `all` (the default), `units`, `scenarios` (every fixed scenario), `seasons`, or scenario names |
| `--days N` | Length of season runs. A run of 50 days or more also crosses the 49.7-day `millis()` wrap |
| `--season S` | `winter`, `spring`, `summer`, `fall` or `all` (the default), for season runs |
| `--fan PLAN` | Season runs: `schedule` (the default: the fan switched on for a spell on some days), `auto` or `on` |
| `--setpoint F` | Season runs: hold one setpoint, within the thermostat's range, in place of the household schedule |
| `--seed N` | Weather, sensor noise and random faults. The same seed gives the same run |
| `--step-ms N` | Simulated time between loop passes, between the firmware's own loop pause and a far longer step (`STEP_MS_MIN`, `STEP_MS_MAX` in `thermo_test.cpp`). A long step runs much faster, and the firmware's timers are all seconds or longer |
| `--sensor-log N` | Trace every Nth DHT22 reading; faulted reads are always traced |
| `--snapshot N` | Minutes between WORLD lines |
| `--out DIR` | Output folder (`test/output` unless given) |

## Output

Each run writes these files to `test/output/` (git-ignored):

- **`<run>.log`**: the detailed trace. Every line starts with the simulated day and time, then the Pico's uptime.
- **`<run>.csv`**: rows at a steady interval of simulated time (`CSV_INTERVAL_US` in `thermo_test.cpp`), for plotting. Columns: outdoor, indoor air, structure and at-sensor temperatures, humidity, setpoint, mode, fan, W1/Y1/G, sensor state, and whether the Pico is on.
- **`summary.txt`**: one line per run, plus the first failures.

Trace line categories:

| Category | Holds |
| --- | --- |
| `SENSOR` | Every DHT22 reading:<br>• the room and at-sensor temperatures<br>• the bytes the sensor sent, decoded<br>• any injected fault<br>• what the firmware made of it and the sensor state |
| `GPIO` | Every relay pin write, with all three contacts after it, and the relay pins' drive strength |
| `FW` | Every firmware log line |
| `API` | Every request and its reply (status and log replies in full) |
| `WORLD` | Outdoor temperature, indoor air / structure / at-sensor temperatures, humidity, mode, fan, setpoint, relays, sensor state, and furnace and coil output |
| `EEPROM` · `WIFI` · `WDOG` · `BOOT` · `RESET` | The flash, the access point, the watchdog, boots and resets |
| `EVENT` | Injected faults and outages |
| `STATUS` | The full status reply at the end of every day and of the run |
| `DAY` | Per-day and whole-run summary:<br>• temperatures and humidity<br>• heat, cool and fan run time and starts<br>• comfort<br>• sensor reads<br>• EEPROM writes<br>• API requests and boots |
| `EXPECT` · `FAIL` | Scenario expectations met, and any broken rule or expectation |

## Independent audit

```bash
python3 test/audit_logs.py test/output
```

The audit re-reads every trace and checks the behaviour a second time, from the log text alone and without the C++ checker:

- the relay timings, order and starts per hour
- the switching temperatures against the setpoint
- every DHT22 frame decoded again, put through the plausibility and jump checks again, and compared with what the firmware reported
- the stale, failed and lockout timing
- the blower run-on
- EEPROM spacing and contents, and the settings restored after a restart
- Wi-Fi retry spacing and watchdog reset timing

It prints any problems, then the measured values (minimum, median and maximum) and event counts.

## How it works

| Part | What it does |
| --- | --- |
| `mocks/` | Stand-ins for `Arduino.h`, `WiFi.h`, `EEPROM.h`, `neotimer.h` and the pico-sdk GPIO, timer, watchdog and mutex headers. `sim_creds.h` holds test Wi-Fi credentials; the script points the sketch copy's `#include "creds.h"` at it, so the real one is never used |
| `sim_hal.cpp` | Simulated hardware:<br>• the clock: every `time_us_32()` call costs a little simulated time, so the DHT22 busy-wait loops see time pass as on the RP2040<br>• the GPIO pins<br>• a DHT22 that answers the start signal with real pulse lengths<br>• the flash sector<br>• an access point<br>• the watchdog<br>• the HTTP reply buffers in place of `http.cpp` |
| `sim_house.cpp` | The weather: daily fronts and a curve coldest before dawn and warmest in the afternoon, with clouds.<br>The house (two thermal masses, the indoor air and the structure) gains heat from sun, people and cooking and loses it to outdoors. Equipment and sensor:<br>• the furnace, with heat exchanger lag<br>• the AC, with coil lag and dehumidification<br>• the DHT22, which lags the air<br>The model's sizes and lags are the constants at the top of the file |
| `thermo_test.cpp` | Each boot runs in a forked child process. A power cut, watchdog reset or the Wi-Fi restart starts the firmware from its pristine globals, while the house, the clock, the flash and the watchdog scratch registers carry on in shared memory. Both cores' loops run in turn each step; a `delay()` or a Wi-Fi join holds only its own core |
| `thermo_units.cpp` | Includes `thermo.cpp` directly, so its internal functions can be unit tested; the scenarios link against this copy |

The HTTP decoder in `http.cpp` is not compiled here: requests reach the API routes (`runCommand()`) already decoded, as `http.cpp` hands them over. Nor are the real Wi-Fi library, lwIP or flash, so their behaviour is only what the mocks model.
