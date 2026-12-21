// fcdevice.cpp — the Fadecandy board's USB protocol, layouts and link
// (see fcdevice.h)

#include "fcdevice.h"

#include <algorithm>
#include <cmath>
#include <cstdio>
#include <iostream>

#include <libusb.h>

namespace fadecandy {

namespace {

constexpr uint16_t VENDOR_ID = 0x1d50;
constexpr uint16_t PRODUCT_ID = 0x607a;
constexpr int USB_INTERFACE = 0;
constexpr unsigned char OUT_ENDPOINT = 0x01;

constexpr uint8_t TYPE_FRAMEBUFFER = 0x00;
constexpr uint8_t TYPE_LUT = 0x40;
constexpr uint8_t TYPE_CONFIG = 0x80;
constexpr uint8_t FINAL_PACKET = 0x20;

constexpr int LUT_ENTRIES_PER_CHANNEL = 257;
constexpr int LUT_CHANNELS = 3;
constexpr size_t LUT_FIRST_ENTRY_BYTE = 2;  // after the control byte and a pad byte
constexpr uint32_t LUT_ENTRY_MAX = 0xFFFF;

// Range 100-5000 ms. How often a missing or refused board is looked for again.
constexpr int OPEN_RETRY_MS = 1000;
// Range 20-2000 ms. A frame normally goes in about 2 ms; the firmware holds a
// frame off only while it takes the one before.
constexpr unsigned int SEND_TIMEOUT_MS = 100;
// Range 1-50. Sends in a row that time out before the board is taken for wedged
// and opened again.
constexpr int MAX_FAILED_SENDS = 5;

constexpr int BYTES_PER_PIXEL = 3;

// Writes each packet's control byte: `type`, its index, and the final bit on
// the last one, which makes the firmware take the whole block.
void writeControlBytes(uint8_t type, PacketBlock& packets) {
    for (size_t packetIndex = 0; packetIndex < PACKETS_PER_BLOCK; ++packetIndex) {
        uint8_t controlByte = static_cast<uint8_t>(type | packetIndex);
        const bool isLastPacket = (packetIndex == PACKETS_PER_BLOCK - 1);
        if (isLastPacket == true) {
            controlByte = static_cast<uint8_t>(controlByte | FINAL_PACKET);
        }
        packets[packetIndex * PACKET_BYTES] = controlByte;
    }
}

// One LUT entry, 0-65535: the light for 8-bit level `entryIndex` (0-256, the
// last one past 255 for the firmware's interpolation), as fcserver worked it
// out, times the luminance scale.
uint16_t lutEntry(int entryIndex, double whitepoint, double luminanceScale) {
    const double levelInput = static_cast<double>(entryIndex << 8) / 65535.0;
    const double whiteInput = levelInput * whitepoint;
    double light = 0.0;
    if (whiteInput > 0.0) {
        light = std::pow(whiteInput, LUT_GAMMA);
    }
    const double scaledLight = light * luminanceScale;
    const int64_t roundedEntry = static_cast<int64_t>((scaledLight * LUT_ENTRY_MAX) + 0.5);
    const int64_t clampedEntry = std::clamp<int64_t>(roundedEntry, 0, LUT_ENTRY_MAX);
    return static_cast<uint16_t>(clampedEntry);
}

// The 93-LED ring's whitepoint, as fc.93ringinv.json gave fcserver.
constexpr double RING_WHITEPOINT = 0.98;
// Strips' and grids' whitepoint, as fc.3x60strips.json gave fcserver.
constexpr double STRIP_WHITEPOINT = 1.0;
// The 93-LED ring's rings from the centre out, one per output: how many LEDs each has.
const int RING_LED_COUNTS[] = {1, 8, 12, 16, 24, 32};

// One ring on each output, from the centre out: frame pixel -> board pixel.
std::vector<int> ringBoardPixels() {
    std::vector<int> boardPixels;
    int outputIndex = 0;
    for (int ringLedCount : RING_LED_COUNTS) {
        const int outputStart = outputIndex * PIXELS_PER_OUTPUT;
        for (int ledIndex = 0; ledIndex < ringLedCount; ++ledIndex) {
            boardPixels.push_back(outputStart + ledIndex);
        }
        outputIndex = outputIndex + 1;
    }
    return boardPixels;
}

// Strip n on output n, mounted end-first: frame pixel -> board pixel.
std::vector<int> stripsBoardPixels(int stripCount, int ledsPerStrip) {
    std::vector<int> boardPixels;
    for (int stripIndex = 0; stripIndex < stripCount; ++stripIndex) {
        const int outputStart = stripIndex * PIXELS_PER_OUTPUT;
        const int lastLedPixel = outputStart + ledsPerStrip - 1;
        for (int ledIndex = 0; ledIndex < ledsPerStrip; ++ledIndex) {
            boardPixels.push_back(lastLedPixel - ledIndex);
        }
    }
    return boardPixels;
}

// Panel row n on output n, the picture turned `rotationDegrees`: picture
// pixel (frame order) -> board pixel.
std::vector<int> gridBoardPixels(int panelWidth, int panelHeight, int rotationDegrees) {
    std::vector<int> boardPixels;
    const int pixelCount = panelWidth * panelHeight;
    for (int pictureIndex = 0; pictureIndex < pixelCount; ++pictureIndex) {
        int panelX = 0;
        int panelY = 0;
        gridPanelPosition(pictureIndex, panelWidth, panelHeight, rotationDegrees, panelX, panelY);
        const int outputStart = panelY * PIXELS_PER_OUTPUT;
        boardPixels.push_back(outputStart + panelX);
    }
    return boardPixels;
}

}  // namespace

// ---------------------------------------------------------------------------
// USB protocol
// ---------------------------------------------------------------------------

PacketBlock emptyFramePackets() {
    PacketBlock framePackets{};
    writeControlBytes(TYPE_FRAMEBUFFER, framePackets);
    return framePackets;
}

void buildLutPackets(double whitepoint, double luminanceScale, PacketBlock& lutPackets) {
    lutPackets.fill(0);
    writeControlBytes(TYPE_LUT, lutPackets);

    size_t packetIndex = 0;
    size_t byteInPacket = LUT_FIRST_ENTRY_BYTE;
    for (int channelIndex = 0; channelIndex < LUT_CHANNELS; ++channelIndex) {
        for (int entryIndex = 0; entryIndex < LUT_ENTRIES_PER_CHANNEL; ++entryIndex) {
            const uint16_t entryValue = lutEntry(entryIndex, whitepoint, luminanceScale);
            const size_t entryByte = (packetIndex * PACKET_BYTES) + byteInPacket;
            lutPackets[entryByte] = static_cast<uint8_t>(entryValue & 0xFF);
            lutPackets[entryByte + 1] = static_cast<uint8_t>(entryValue >> 8);
            byteInPacket = byteInPacket + 2;
            if (byteInPacket >= PACKET_BYTES) {
                byteInPacket = LUT_FIRST_ENTRY_BYTE;
                packetIndex = packetIndex + 1;
            }
        }
    }
}

ConfigPacket buildConfigPacket(uint8_t flags) {
    ConfigPacket configPacket{};
    configPacket[0] = TYPE_CONFIG;
    configPacket[1] = flags;
    return configPacket;
}

// ---------------------------------------------------------------------------
// Layouts
// ---------------------------------------------------------------------------

bool buildBoardLayout(const LedLayout& layout, BoardLayout& boardLayout, std::string& failureReason) {
    const LedShape& shape = layout.getShape();
    if (shape.kind == LedShapeKind::RING) {
        boardLayout.boardPixels = ringBoardPixels();
        boardLayout.whitepoint = RING_WHITEPOINT;
        return true;
    }
    // Strips and grid rows alike: one per output, at most an output long.
    const bool isTooMany = shape.rows > BOARD_OUTPUTS;
    const bool isTooLong = shape.columns > PIXELS_PER_OUTPUT;
    if (isTooMany == true || isTooLong == true) {
        const char* rowName = (shape.kind == LedShapeKind::STRIPS) ? "strips" : "rows";
        failureReason = std::to_string(shape.rows) + " " + rowName + " of " + std::to_string(shape.columns) +
                        " LEDs do not fit the board's " + std::to_string(BOARD_OUTPUTS) + " outputs of " +
                        std::to_string(PIXELS_PER_OUTPUT);
        return false;
    }
    if (shape.kind == LedShapeKind::STRIPS) {
        boardLayout.boardPixels = stripsBoardPixels(shape.rows, shape.columns);
    } else {
        boardLayout.boardPixels = gridBoardPixels(shape.columns, shape.rows, layout.getRotationDegrees());
    }
    boardLayout.whitepoint = STRIP_WHITEPOINT;
    return true;
}

bool FramePacker::configure(const BoardLayout& boardLayout, size_t frameBytes) {
    pixelCopies.clear();
    const int framePixels = static_cast<int>(frameBytes / BYTES_PER_PIXEL);
    const int mappedPixels = static_cast<int>(boardLayout.boardPixels.size());
    if (mappedPixels > framePixels) {
        std::cerr << "fadecandy: " << mappedPixels << " LEDs wired but frames hold " << framePixels << "\n";
        return false;
    }

    for (int framePixel = 0; framePixel < mappedPixels; ++framePixel) {
        const int boardPixel = boardLayout.boardPixels[static_cast<size_t>(framePixel)];
        if (boardPixel < 0 || boardPixel >= BOARD_PIXELS) {
            std::cerr << "fadecandy: frame pixel " << framePixel << " wired to board pixel " << boardPixel
                      << ", past the board's " << BOARD_PIXELS << "\n";
            pixelCopies.clear();
            return false;
        }
        const int packetIndex = boardPixel / PIXELS_PER_PACKET;
        const int pixelInPacket = boardPixel % PIXELS_PER_PACKET;
        const int packetStart = packetIndex * static_cast<int>(PACKET_BYTES);
        const int byteInPacket = 1 + (pixelInPacket * BYTES_PER_PIXEL);  // after the control byte
        PixelCopy pixelCopy{};
        pixelCopy.frameOffset = static_cast<uint16_t>(framePixel * BYTES_PER_PIXEL);
        pixelCopy.packetOffset = static_cast<uint16_t>(packetStart + byteInPacket);
        pixelCopies.push_back(pixelCopy);
    }
    return true;
}

void FramePacker::pack(const uint8_t* frame, size_t frameBytes, PacketBlock& framePackets) const {
    uint8_t* const packetBytes = framePackets.data();
    for (const PixelCopy& pixelCopy : pixelCopies) {
        const size_t pixelEnd = static_cast<size_t>(pixelCopy.frameOffset) + BYTES_PER_PIXEL;
        if (pixelEnd > frameBytes) {
            continue;
        }
        const uint8_t* const source = frame + pixelCopy.frameOffset;
        uint8_t* const destination = packetBytes + pixelCopy.packetOffset;
        destination[0] = source[0];
        destination[1] = source[1];
        destination[2] = source[2];
    }
}

// ---------------------------------------------------------------------------
// The USB link
// ---------------------------------------------------------------------------

Device::~Device() {
    // The board keeps showing the last frame it was sent.
    if (deviceHandle != nullptr) {
        libusb_release_interface(deviceHandle, USB_INTERFACE);
        libusb_close(deviceHandle);
        deviceHandle = nullptr;
    }
    if (usbContext != nullptr) {
        libusb_exit(usbContext);
        usbContext = nullptr;
    }
}

bool Device::tryOpen(TimePoint now) {
    if (deviceHandle != nullptr || now < nextOpenTime) {
        return false;
    }
    nextOpenTime = now + std::chrono::milliseconds(OPEN_RETRY_MS);

    if (usbContext == nullptr) {
        const int initResult = libusb_init(&usbContext);
        if (initResult < 0) {
            std::cerr << "fadecandy: libusb_init failed: " << libusb_error_name(initResult) << "\n";
            usbContext = nullptr;
            return false;
        }
    }

    libusb_device_handle* const openedHandle = libusb_open_device_with_vid_pid(usbContext, VENDOR_ID, PRODUCT_ID);
    if (openedHandle == nullptr) {
        if (isWaitingReported == false) {
            std::cerr << "fadecandy: no board on USB, looking again every " << OPEN_RETRY_MS << " ms\n";
            isWaitingReported = true;
        }
        return false;
    }
    const int claimResult = libusb_claim_interface(openedHandle, USB_INTERFACE);
    if (claimResult < 0) {
        if (isWaitingReported == false) {
            std::cerr << "fadecandy: cannot claim the board (" << libusb_error_name(claimResult)
                      << "), trying again every " << OPEN_RETRY_MS << " ms\n";
            isWaitingReported = true;
        }
        libusb_close(openedHandle);
        return false;
    }

    deviceHandle = openedHandle;
    failedSends = 0;
    isWaitingReported = false;

    libusb_device_descriptor deviceDescriptor{};
    unsigned char serialText[64] = {0};
    libusb_get_device_descriptor(libusb_get_device(deviceHandle), &deviceDescriptor);
    libusb_get_string_descriptor_ascii(deviceHandle, deviceDescriptor.iSerialNumber, serialText, sizeof(serialText));
    const unsigned int versionMajor = deviceDescriptor.bcdDevice >> 8;
    const unsigned int versionMinor = deviceDescriptor.bcdDevice & 0xFF;
    char versionText[16] = {0};
    std::snprintf(versionText, sizeof(versionText), "%x.%02x", versionMajor, versionMinor);
    std::cerr << "fadecandy: opened board " << reinterpret_cast<const char*>(serialText) << ", firmware "
              << versionText << "\n";
    return true;
}

bool Device::send(const uint8_t* bytes, size_t byteCount) {
    if (deviceHandle == nullptr) {
        return false;
    }
    int transferredBytes = 0;
    const int requestedBytes = static_cast<int>(byteCount);
    // libusb takes a non-const buffer for both directions; an OUT transfer only reads it.
    unsigned char* const sendBuffer = const_cast<unsigned char*>(bytes);
    const int transferResult = libusb_bulk_transfer(deviceHandle, OUT_ENDPOINT, sendBuffer, requestedBytes,
                                                    &transferredBytes, SEND_TIMEOUT_MS);
    const bool isAllSent = (transferResult == 0) && (transferredBytes == requestedBytes);
    if (isAllSent == true) {
        failedSends = 0;
        return true;
    }

    // A stalled endpoint is cleared and the data sent again next time.
    if (transferResult == LIBUSB_ERROR_PIPE) {
        libusb_clear_halt(deviceHandle, OUT_ENDPOINT);
    }
    const bool isTransient = (transferResult == 0) || (transferResult == LIBUSB_ERROR_TIMEOUT) ||
                             (transferResult == LIBUSB_ERROR_PIPE) || (transferResult == LIBUSB_ERROR_INTERRUPTED);
    if (isTransient == false) {
        closeDevice(libusb_error_name(transferResult));
        return false;
    }
    failedSends = failedSends + 1;
    if (failedSends >= MAX_FAILED_SENDS) {
        closeDevice("it stopped taking data");
    }
    return false;
}

void Device::closeDevice(const char* reason) {
    std::cerr << "fadecandy: closing the board: " << reason << "\n";
    libusb_release_interface(deviceHandle, USB_INTERFACE);
    libusb_close(deviceHandle);
    deviceHandle = nullptr;
    failedSends = 0;
    nextOpenTime = std::chrono::steady_clock::now() + std::chrono::milliseconds(OPEN_RETRY_MS);
}

}  // namespace fadecandy
