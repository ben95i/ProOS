// fcdevice.h — the Fadecandy board: its USB protocol, its layouts, its link
//
// pixelserver drives the Fadecandy itself over libusb (fcoutput.cpp), with no
// fcserver in between. The board's firmware interpolates between frames, maps
// each 8-bit channel through a 16-bit colour LUT and dithers the result onto
// its WS2812 strips; this file builds what the firmware reads:
//
//   frame   25 packets of 21 RGB pixels: 512 pixels, 64 on each of 8 outputs
//   LUT     25 packets of 31 little-endian entries, 257 per channel (R, G, B)
//   config  1 packet of firmware flags (dither, interpolation, activity LED)
//
// Each packet is 64 bytes, its first byte a control byte (type, final bit,
// index), sent in one bulk transfer to endpoint 1. The formats are the ones
// fcserver (github.com/PimentNoir/fadecandy, MIT licence) sent.
//
//   fadecandy::BoardLayout boardLayout;
//   std::string failureReason;
//   fadecandy::buildBoardLayout(layout, boardLayout, failureReason);
//   fadecandy::FramePacker framePacker;
//   framePacker.configure(boardLayout, layout.getFrameBytes());
//   fadecandy::PacketBlock framePackets = fadecandy::emptyFramePackets();
//   framePacker.pack(frame.data(), frame.size(), framePackets);
//   fadecandy::Device device;
//   device.restartBoard();  // once, before the board is first opened
//   if (device.tryOpen(now)) device.send(framePackets.data(), framePackets.size());

#pragma once

#include <array>
#include <chrono>
#include <cstddef>
#include <cstdint>
#include <string>
#include <vector>

#include "ledlayout.h"

struct libusb_context;
struct libusb_device_handle;

namespace fadecandy {

// ---------------------------------------------------------------------------
// USB protocol
// ---------------------------------------------------------------------------

constexpr size_t PACKET_BYTES = 64;
constexpr size_t PACKETS_PER_BLOCK = 25;  // a frame or a LUT
constexpr size_t BLOCK_BYTES = PACKET_BYTES * PACKETS_PER_BLOCK;
constexpr int PIXELS_PER_PACKET = 21;
constexpr int BOARD_OUTPUTS = 8;
constexpr int PIXELS_PER_OUTPUT = 64;
constexpr int BOARD_PIXELS = BOARD_OUTPUTS * PIXELS_PER_OUTPUT;

// Firmware flags (the config packet). 0 keeps the board's defaults:
// dithering, interpolation, and the LED lit by USB activity.
constexpr uint8_t FLAG_NO_DITHERING = 1 << 0;
constexpr uint8_t FLAG_NO_INTERPOLATION = 1 << 1;
constexpr uint8_t FLAG_NO_ACTIVITY_LED = 1 << 2;
constexpr uint8_t FLAG_LED_ON = 1 << 3;

// The gamma of the colour LUT, as fc.<ledtype>.json gave fcserver.
constexpr double LUT_GAMMA = 2.5;

// A frame or a LUT as sent: 25 packets of 64 bytes.
using PacketBlock = std::array<uint8_t, BLOCK_BYTES>;
using ConfigPacket = std::array<uint8_t, PACKET_BYTES>;

// A frame block with every pixel black and each packet's control byte set.
PacketBlock emptyFramePackets();

// The LUT block for a whitepoint (0-1, the same for each channel) and a
// luminance scale (0-1, the brightness): entry i of each channel is
// 65535 × scale × (whitepoint × i/256)^LUT_GAMMA. At scale 1 it is the LUT
// fcserver sent for the same gamma and whitepoint.
//   buildLutPackets(0.98, 0.5, lutPackets);   // half the light
void buildLutPackets(double whitepoint, double luminanceScale, PacketBlock& lutPackets);

// The config packet carrying `flags` (FLAG_... above).
ConfigPacket buildConfigPacket(uint8_t flags);

// ---------------------------------------------------------------------------
// Layouts: where each LED of a frame sits on the board
// ---------------------------------------------------------------------------

// One display's wiring and colour: the board pixel (0-511; output n holds
// 64n to 64n + 63) each frame pixel goes to, in frame order, and the whitepoint.
struct BoardLayout {
    std::vector<int> boardPixels;
    double whitepoint = 1.0;
};

// The wiring for a layout, by its shape (LedLayout::getShape()):
//   ring    one ring per output, from the centre out (whitepoint 0.98)
//   strips  strip n on output n, mounted end-first: its first LED at the far
//           end; at most 8 strips of 64
//   grid    panel row n on output n, from the start of the output, the picture
//           turned by the layout's rotation; at most 8 rows of 64
// False, with why in `failureReason`, for a display the board cannot hold.
bool buildBoardLayout(const LedLayout& layout, BoardLayout& boardLayout, std::string& failureReason);

// Copies a frame's pixels into a frame block, each to its place on the board.
// The table is built once; packing is one copy per LED.
class FramePacker {
public:
    // Builds the copy table for frames of `frameBytes` bytes. False, having
    // said why, when a pixel lies past the frame or the board.
    bool configure(const BoardLayout& boardLayout, size_t frameBytes);

    // Writes the mapped pixels of `frame` into `framePackets`, leaving board
    // pixels no LED is wired to black. A frame shorter than configured has only
    // the pixels it holds copied.
    void pack(const uint8_t* frame, size_t frameBytes, PacketBlock& framePackets) const;

private:
    struct PixelCopy {
        uint16_t frameOffset;   // first byte of the pixel in the frame
        uint16_t packetOffset;  // first byte of the pixel in the frame block
    };
    std::vector<PixelCopy> pixelCopies;
};

// ---------------------------------------------------------------------------
// The USB link
// ---------------------------------------------------------------------------

// The first Fadecandy on the USB bus, opened and released by this one object.
// Sends are synchronous: the firmware holds off a frame until it has taken the
// one before, so a send waits a few milliseconds at most and frames never
// queue. Used from one thread only (the output thread).
class Device {
public:
    using TimePoint = std::chrono::steady_clock::time_point;

    Device() = default;
    ~Device();
    Device(const Device&) = delete;
    Device& operator=(const Device&) = delete;

    // True while the board is open.
    bool isOpen() const { return deviceHandle != nullptr; }

    // Restarts the board's chip, which starts it with its packet buffers clean;
    // call once at start, before tryOpen(). Firmware 1.07 frees a buffer still in
    // use each time USB sets it up again without a loss of power, as a reboot of
    // a Pi that keeps its USB port powered does. A colour LUT sent later can then
    // leave two packets sharing a buffer, and a dark gap sweeps along the LEDs
    // until the chip restarts.
    //
    // The restart goes through the firmware update mode (DFU): the board is sent
    // to its bootloader, which an empty update makes start the firmware again. No
    // flash is written. It takes about a second, a few at most, and returns early
    // on a shutdown before the board has left its firmware. With no board, or one
    // that does not restart, it says so where it matters and tryOpen() carries on.
    // A board an earlier run left in its bootloader is started again too.
    void restartBoard();

    // When a closed board is next looked for by tryOpen().
    TimePoint nextOpenAttemptTime() const { return nextOpenTime; }

    // Opens the board when it is closed and the retry delay has passed. True
    // only when it was opened by this call, so the caller sends its config,
    // LUT and frame again.
    bool tryOpen(TimePoint now);

    // Sends `byteCount` bytes (a block or a config packet). False when they
    // did not all go; a board that is gone or keeps failing is closed, to be
    // opened again by tryOpen().
    bool send(const uint8_t* bytes, size_t byteCount);

private:
    // Starts libusb when it is not yet; false, having said why, when it cannot.
    bool startUsb();

    // Waits up to `timeoutMs` for the product to be on USB and opens it; nullptr
    // when it does not come, or with `endsOnShutdown` once a shutdown is asked
    // for: waitForProduct(PRODUCT_ID, 3000, true)
    libusb_device_handle* waitForProduct(uint16_t productId, int timeoutMs, bool endsOnShutdown);

    // Sends a board running its firmware to its bootloader, and closes
    // `boardHandle`. False, having said why, when it refused and so stays as it is.
    bool enterBootloader(libusb_device_handle* boardHandle);

    // Has an idle bootloader start the firmware, and closes `bootloaderHandle`.
    // False, having said why, when it is not idle or does not take it.
    bool leaveBootloader(libusb_device_handle* bootloaderHandle);

    // Releases and closes the board, saying why, to be looked for again later.
    void closeDevice(const char* reason);

    libusb_context* usbContext = nullptr;
    libusb_device_handle* deviceHandle = nullptr;
    TimePoint nextOpenTime{};
    int failedSends = 0;
    bool isWaitingReported = false;
};

}  // namespace fadecandy
