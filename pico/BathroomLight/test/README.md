# BathroomLight host test

Runs the real firmware (`BathroomLight.ino` and every `.cpp` beside it) on a PC against simulated hardware, and compares everything it does with a recorded run. You only need `g++` (or `clang++`) on Linux or macOS. No Arduino tools or Pico are needed.

```bash
bash test/run_tests.sh --record
bash test/run_tests.sh
```

The first records a run into `golden/`, the second compares a new run with it: it prints `same` or `DIFFERS` (with the first lines of the difference) for each scenario and exits with 0 when every scenario matches, 1 otherwise.

The test checks that the firmware still does what it did, not that what it did was right: it exists so the code can be moved between files or tidied with proof that nothing changed. `golden/` is git-ignored, so it holds only what was last recorded on this machine: record from the code as it stands **before** changing it (on a fresh checkout there is no recorded run, and the script says so), then compare after the change.

## How it works

`mocks/` holds stand-ins for the headers the firmware includes (`Arduino.h`, `WiFi.h`, `EEPROM.h`, `DFRobot_C4002.h`, `neotimer.h`), and `sim_hal.cpp` the simulated hardware behind them. The firmware itself is compiled unchanged, each `.cpp` as a file of its own as the Arduino build does, with `creds.h` swapped for `mocks/sim_creds.h`, so the real credentials are never read. `mocks/neotimer.h` defines its functions in the header as the real library does, so a second file including it fails to link here too.

`light_test.cpp` drives the firmware only from the outside: it sends HTTP requests to the simulated server, sets who the simulated sensor sees, and moves the simulated clock on. Each scenario writes a transcript of everything the firmware did:

| In the transcript | From |
| --- | --- |
| `+   12.340  …` | The time since power-on of every line |
| `http GET /?5,0,200~ -> HTTP/1.1 200 OK, 87 bytes, hash …` and `\| …` lines | Each reply: its status line, a hash of every byte sent, and its body |
| `pin 18 = HIGH`, `pinMode …` | Every pin write |
| `pwm pin 19: 295 writes from … to …, duty first … last …, hash …` | LED0's PWM, a run of writes as one line; the hash covers every duty and its time |
| `c4002 setDetectRange(0, 150) -> accepted` | Every call to the sensor library and its outcome |
| `eeprom commit: 7e0d74…` | Every EEPROM write, with the settings block's bytes |
| `wifi …`, `connect to 192.168.1.16:80`, `delay 50 ms` | Wi-Fi calls, time requests and blocking delays |

The rolling log and the status page, which most scenarios end with, show the firmware's own state. The compile date and time are fixed by `run_tests.sh`, so the firmware ID in the EEPROM bytes is the same on every run.

Each boot of a scenario runs in a process of its own, so the firmware's variables start as they do at power-up; only the simulated flash carries over to the next boot.

## Scenarios

| Scenario | What it runs |
| --- | --- |
| `boot` | Power-up from an erased flash, then every read command, the status (with and without the sensor read back) and the log |
| `commands` | Every command number, the known ones and some past the last, each with a spread of values, valid and refused, then requests that are not well formed, other methods and line endings, over-long requests, and clients that stall, hang up or send nothing |
| `fades` | LED0 on and off at each fade time, the fade preview, levels set directly, commands arriving during a fade, a preview cut short, LED1 and both LEDs |
| `modes` | Each light mode of each LED against every on and off command, with the zone occupied and empty |
| `motion` | Someone arriving, holding still, stepping back and leaving, in both report layouts and one the firmware does not know; reports with a bad checksum, noise, cut-off and odd frames; settings changed and lights switched off while someone is there |
| `sensor-late` | A sensor silent at power-on, then one that rejects settings, a range change that needs a second try, and a sensor that stops answering |
| `wifi` | No access point at power-on, then the connection dropping and returning |
| `clock` | No time server at boot, a sync on command, the night starting and ending with someone there, night settings changed at night, a server failing in each way, a sync held back by a fade, refused values, then many hours with the retry schedule and a daylight saving change |
| `eeprom` | Several boots on one flash: settings saved once the save interval has passed, a change undone, a failed write, a change lost at power-off; the restart; one byte of the block flipped; another build's block; a flash that cannot be written |
| `millis-wrap` | `millis()` wrapping soon after power-on, during an off delay, a fade, a pending save and a Wi-Fi outage |

## After a change

- A change that should not alter behaviour (moving code, renaming, tidying): record before it if `golden/` is missing or stale, make the change, run the test; every scenario must say `same`.
- A change in behaviour that is meant: run the test, read each difference to see that it is the one intended and nothing else, then record the new run:

```bash
bash test/run_tests.sh --record
```

- A new feature needs its own lines in a scenario of `light_test.cpp` (or a new scenario in `SCENARIOS`), then `--record`.

Options, as environment variables: `SANITIZE=1` builds with the address and undefined behaviour sanitizers, `CXX=clang++` picks the compiler, and `SKETCH_DIR=<folder>` tests a copy of the sketch in another folder.

`build/`, `output/` and `golden/` are made by the script and are git-ignored. `output/<scenario>.txt` is the latest run, to compare with `golden/<scenario>.txt`.

## What it does not cover

The mocks are not the Pico: the real Wi-Fi stack, the flash, the PWM hardware, the sensor and the timing of a real superloop are not tested, and neither is the Arduino build itself. After the test passes, the firmware still has to be built in the Arduino IDE and tried on the light.
