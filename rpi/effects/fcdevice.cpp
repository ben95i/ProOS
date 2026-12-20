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

// The layouts of the LED types wired to a Fadecandy: the maps fcserver read
// from fc.<ledtype>.json.
const std::vector<BoardLayout>& boardLayouts() {
    static const std::vector<BoardLayout> layouts = {
        // LEDwall's ring: one ring of LEDs on each output, from the centre out
        {"93ringinv", {{0, 0, 1}, {1, 64, 8}, {9, 128, 12}, {21, 192, 16}, {37, 256, 24}, {61, 320, 32}}, 0.98},
        // Kitchen: three strips of 60 on outputs 0-2, each mounted end-first
        {"3x60strips", {{0, 59, -60}, {60, 123, -60}, {120, 187, -60}}, 1.0},
    };
    return layouts;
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

const BoardLayout* findBoardLayout(const std::string& ledType) {
    for (const BoardLayout& boardLayout : boardLayouts()) {
        if (ledType == boardLayout.ledType) {
            return &boardLayout;
        }
    }
    return nullptr;
}

bool FramePacker::configure(const BoardLayout& boardLayout, size_t frameBytes) {
    pixelCopies.clear();
    const int framePixels = static_cast<int>(frameBytes / BYTES_PER_PIXEL);

    for (const MapRun& mapRun : boardLayout.runs) {
        const bool isReversed = (mapRun.count < 0);
        const int boardStep = isReversed ? -1 : 1;
        const int runLength = std::abs(mapRun.count);
        const int lastFramePixel = mapRun.firstFramePixel + runLength - 1;
        const int lastBoardPixel = mapRun.firstBoardPixel + (boardStep * (runLength - 1));
        const bool isFrameRangeValid = (mapRun.firstFramePixel >= 0) && (lastFramePixel < framePixels);
        const int lowestBoardPixel = std::min(mapRun.firstBoardPixel, lastBoardPixel);
        const int highestBoardPixel = std::max(mapRun.firstBoardPixel, lastBoardPixel);
        const bool isBoardRangeValid = (lowestBoardPixel >= 0) && (highestBoardPixel < BOARD_PIXELS);
        if (isFrameRangeValid == false || isBoardRangeValid == false) {
            std::cerr << "fadecandy: layout " << boardLayout.ledType << " maps frame pixels "
                      << mapRun.firstFramePixel << "-" << lastFramePixel << " outside a frame of " << framePixels
                      << " pixels or the board's " << BOARD_PIXELS << "\n";
            pixelCopies.clear();
            return false;
        }

        for (int stepIndex = 0; stepIndex < runLength; ++stepIndex) {
            const int framePixel = mapRun.firstFramePixel + stepIndex;
            const int boardPixel = mapRun.firstBoardPixel + (boardStep * stepIndex);
            const int packetIndex = boardPixel / PIXELS_PER_PACKET;
            const int pixelInPacket = boardPixel % PIXELS_PER_PACKET;
            const int packetStart = packetIndex * static_cast<int>(PACKET_BYTES);
            const int byteInPacket = 1 + (pixelInPacket * BYTES_PER_PIXEL);  // after the control byte
            PixelCopy pixelCopy{};
            pixelCopy.frameOffset = static_cast<uint16_t>(framePixel * BYTES_PER_PIXEL);
            pixelCopy.packetOffset = static_cast<uint16_t>(packetStart + byteInPacket);
            pixelCopies.push_back(pixelCopy);
        }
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
