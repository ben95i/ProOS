#!/bin/bash
## BathroomLight host test: builds light_test with the system C++ compiler, runs every scenario
## and compares each transcript with the one in golden/.
## Usage: test/run_tests.sh --record    write golden/ from this run: before changing the code,
##                                      or after a change in behaviour that is meant
##        test/run_tests.sh             compare with golden/, exit 1 on any difference
## golden/ is git-ignored, so a fresh checkout has none until a run is recorded.
## Needs g++ (or set CXX=clang++) on Linux or macOS; no Arduino tools.
## SANITIZE=1 builds with the address and undefined behaviour sanitizers.
## SKETCH_DIR=<folder> tests a copy of the sketch somewhere else.
set -e

testDir="$(cd "$(dirname "$0")" && pwd)"
sketchDir="${SKETCH_DIR:-$(dirname "$testDir")}"
buildDir="$testDir/build"
outputDir="$testDir/output"
goldenDir="$testDir/golden"
compiler="${CXX:-g++}"
recordMode=0
if [ "$1" = "--record" ]; then
  recordMode=1
fi
mkdir -p "$buildDir" "$outputDir" "$goldenDir"

## The sketch is compiled from a copy in build/ with its #include "creds.h" pointed at the test
## credentials (mocks/sim_creds.h), so the real (git-ignored) creds.h never reaches the test.
{ echo '#line 1 "BathroomLight.ino"'; sed 's|#include "creds.h"|#include "sim_creds.h"|' "$sketchDir/BathroomLight.ino"; } > "$buildDir/BathroomLight.cpp"
if ! grep -q '#include "sim_creds.h"' "$buildDir/BathroomLight.cpp"; then
  echo "run_tests.sh: BathroomLight.ino no longer has #include \"creds.h\"; update the sed line above" >&2
  exit 1
fi

## Every .cpp of the sketch is compiled as a file of its own, as the Arduino build does. The
## compile date and time are fixed, so the firmware ID stored in the EEPROM is the same on every
## run and the transcripts can hold the EEPROM's bytes.
sanitizerFlags=""
if [ "${SANITIZE:-0}" = "1" ]; then
  sanitizerFlags="-fsanitize=address,undefined -fno-sanitize-recover=undefined"
  export ASAN_OPTIONS="detect_leaks=0"
fi
"$compiler" -std=c++17 -O1 -g -Wall -Wextra -Wno-format-truncation $sanitizerFlags \
  -Wno-builtin-macro-redefined -D__DATE__='"Jan  1 2027"' -D__TIME__='"00:00:00"' \
  -I "$testDir/mocks" -I "$sketchDir" \
  -o "$buildDir/light_test" \
  "$buildDir/BathroomLight.cpp" "$sketchDir"/*.cpp \
  "$testDir/sim_hal.cpp" "$testDir/light_test.cpp"

## Run every scenario
failedCount=0
for scenario in $("$buildDir/light_test" --list); do
  if ! "$buildDir/light_test" "$scenario" > "$outputDir/$scenario.txt"; then
    echo "FAILED  $scenario: the firmware crashed (see test/output/$scenario.txt)"
    failedCount=$((failedCount + 1))
    continue
  fi
  if [ "$recordMode" = "1" ]; then
    cp "$outputDir/$scenario.txt" "$goldenDir/$scenario.txt"
    chmod 644 "$goldenDir/$scenario.txt"
    echo "recorded $scenario ($(wc -l < "$goldenDir/$scenario.txt") lines)"
  elif [ ! -f "$goldenDir/$scenario.txt" ]; then
    echo "MISSING $scenario: no recorded run to compare with; record one first with --record"
    failedCount=$((failedCount + 1))
  elif cmp -s "$outputDir/$scenario.txt" "$goldenDir/$scenario.txt"; then
    echo "same    $scenario"
  else
    echo "DIFFERS $scenario:"
    diff -u "$goldenDir/$scenario.txt" "$outputDir/$scenario.txt" | head -40
    failedCount=$((failedCount + 1))
  fi
done

if [ "$failedCount" != "0" ]; then
  echo "$failedCount scenario(s) do not match golden/"
  exit 1
fi
echo "every scenario matches golden/"
