##### Compiled from Source #####
SRC_BIN="/opt/rpi"
SRC_BKP="/opt/source-backup"
LED_EF="/opt/rpi/effects"
mkdir -p "$SRC_BKP"

## Helpers ############################################

# checksum <file> -> sha256 hash, or empty if the file is missing
checksum() {
  [ -f "$1" ] && sha256sum "$1" | cut -d' ' -f1
}

# build <description> <source> <binary> <compile command...>
# Compares the sha256 of the dropped-in source against the archived copy.
# Rebuilds on a mismatch, whenever the output binary is missing, or whenever a
# file in $SHARED_DEPS has changed, then archives the source either way.
build() {
  local desc="$1" src="$2" out="$3"
  shift 3
  local bkp="$SRC_BKP/$(basename "$src")"

  # A dropped-in source is not required to trigger a rebuild: a shared
  # dependency may have changed, or the binary may be missing. Either way the
  # source was archived by an earlier run, so restore it to compile against.
  if [ ! -f "$src" ] && { [ ! -f "$out" ] || deps_changed $SHARED_DEPS; }; then
    cp -f "$bkp" "$src" 2>/dev/null
  fi

  [ -f "$src" ] || return 0

  if [ "$(checksum "$src")" != "$(checksum "$bkp")" ] || [ ! -f "$out" ] \
     || deps_changed $SHARED_DEPS; then
    echo "Compiling $desc..."
    rm -f "$out"
    "$@"
  fi
  mv -f "$src" "$SRC_BKP/"
}

# Sources linked into more than one binary. build() consults this list on top of
# its own source, so editing a shared file rebuilds every dependent. Set it
# before a section and clear it after; archive_deps runs once the whole section
# has been built, since archiving earlier would make the second and later
# binaries in the section see the shared file as unchanged.
SHARED_DEPS=""

# deps_changed <file...> -> true when any listed file differs from its archive
deps_changed() {
  local dep
  for dep in "$@"; do
    [ -f "$dep" ] || continue
    if [ "$(checksum "$dep")" != "$(checksum "$SRC_BKP/$(basename "$dep")")" ]; then
      return 0
    fi
  done
  return 1
}

# archive_deps <file...> -> copy shared sources to the archive. Copies rather
# than moves: the compile commands reference these files on every run, so they
# have to stay resident in place.
archive_deps() {
  local dep
  for dep in "$@"; do
    [ -f "$dep" ] && cp -f "$dep" "$SRC_BKP/"
  done
  return 0
}

# tool <description> <name> <flags> <libs>
# Standalone single-file programs in $SRC_BIN
tool() {
  local desc="$1" name="$2" flags="$3" libs="$4"
  build "$desc" "$SRC_BIN/$name.cpp" "$SRC_BIN/$name" \
    g++ $flags "$SRC_BIN/$name.cpp" -o "$SRC_BIN/$name" $libs
}

## WS2812B DMA Library ################################
if [ ! -e "/usr/local/include/ws2811/ws2811.h" ]; then
  echo "Compiling WS28xx DMA Library..."
  (
    cd "$LED_EF/ws281x" || exit
    mkdir -p build
    cd build || exit
    cmake ..
    make
    make install
    ldconfig
  )
fi

## LED Pixels #########################################
# pixelserver is one program: the effects, the videos, the output to the LEDs
# (a Fadecandy through fcserver, or WS2812s on GPIO through the ws281x library)
# and the control API the node API calls. Every source below is compiled into
# it, so a change to any of them rebuilds it. The videos need only the OpenCV
# core and videoio modules, so the Pi needs libopencv-core-dev and
# libopencv-videoio-dev rather than all of libopencv-dev (whose opencv4.pc lists
# every module). Some of OpenCV's headers sit under the multiarch path, e.g.
# /usr/include/arm-linux-gnueabihf/opencv4.
OPENCV_LIBS="-I/usr/include/opencv4 -I/usr/include/$(gcc -dumpmachine)/opencv4 \
             -lopencv_core -lopencv_videoio"
pixelSources=""
for pixelModule in controlserver effectrunner effects pixeloutput fcoutput ws281xoutput \
                   opcutils ledlayout audiocapture video \
                   chase maze miami noise orbits oscope spectro stripes textscroll; do
  pixelSources="$pixelSources $LED_EF/$pixelModule.cpp"
done
pixelHeaders=""
for pixelHeader in controlserver effectrunner effect effectspeed pixeloutput opcutils \
                   ledlayout audiocapture colorutils fontlibrary; do
  pixelHeaders="$pixelHeaders $LED_EF/$pixelHeader.h"
done
SHARED_DEPS="$pixelSources $pixelHeaders"

build "LED Pixel Server" "$LED_EF/pixelserver.cpp" "$LED_EF/pixelserver" \
  g++ -std=c++17 -O3 -march=native -mtune=native -Wall \
      "$LED_EF/pixelserver.cpp" $pixelSources \
      -o "$LED_EF/pixelserver" $OPENCV_LIBS -lws2811 -lasound -pthread

archive_deps $SHARED_DEPS
SHARED_DEPS=""

# The programs pixelserver replaced, and their archived sources
for retiredProgram in opcserver fcproxy mp4toleds writecolor textscroll maze oscope spectro \
                      noise orbits miami stripes chase; do
  rm -f "$LED_EF/$retiredProgram" "$SRC_BKP/$retiredProgram.cpp"
done
for retiredSource in opcclient.cpp opcclient.h opcspeed.h httpapiserver.cpp httpapiserver.h; do
  rm -f "$SRC_BKP/$retiredSource"
done

## GPIO / Serial Tools ################################
#    description                    name        flags        libs
tool "GPO Pin Control Program"      gposerver   ""           "-lgpiodcxx"
tool "GPI Pin Monitor Program"      pinmon      "-Wall -O3"  "-lgpiodcxx"
tool "LDR Detector Program"         ldrdetect   ""           "-lgpiodcxx"

## Camera Tools #######################################
#    description                    name        flags                                                           libs
tool "IMX462 RTSP Camera Program"   rtspcam     "-O2 -Wall"                                                     "$(pkg-config --cflags --libs gstreamer-rtsp-server-1.0 gstreamer-rtsp-1.0 gstreamer-1.0)"
tool "Minimotion Recorder Program"  minimotion  "-std=c++17 -O2 -Wall -mcpu=cortex-a53 -mfpu=neon-fp-armv8 -s"  "$(pkg-config --cflags --libs libavformat libavcodec libavutil) -latomic"

build "Z-Term RS232 Communication Program" "$SRC_BIN/ztermcom.c" "/usr/bin/ztermcom" gcc "$SRC_BIN/ztermcom.c" -o /usr/bin/ztermcom

usermod -a -G dialout www-data
usermod -a -G tty www-data
#######################################################
