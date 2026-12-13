#ifndef OPCCLIENT_H
#define OPCCLIENT_H

#include <chrono>
#include <cstdint>
#include <string>
#include <vector>

#include "opcspeed.h"

// Open Pixel Control client.
//
// The socket is non-blocking: if the server stops draining, frames are dropped
// rather than stalling the caller. For a realtime LED feed a dropped frame is
// always better than a frozen render loop, and a late frame is worthless anyway.
//
// The server sends the effect speed back over the same connection (opcspeed.h):
// on connecting, and whenever it changes. It is read with each frame sent and
// kept over a reconnect; an EffectClock (below) runs at it.
class OPCClient {
public:
    OPCClient(const std::string& hostAddress = "127.0.0.1", int portNumber = 7890);
    ~OPCClient();

    // Owns a file descriptor, so copying would double-close it.
    OPCClient(const OPCClient&) = delete;
    OPCClient& operator=(const OPCClient&) = delete;

    // Transmits a raw RGB payload [red, green, blue, red, green, blue...]
    // wrapped in the 4-byte OPC protocol header.
    //
    // Returns false when the frame did not go out: no connection, the server is
    // backed up, or the payload exceeds what the protocol can describe. The
    // caller is expected to carry on and try again next frame.
    bool sendPixelPayload(uint8_t channelIndex, const uint8_t* payloadDataPointer, size_t payloadByteSize);

    void disconnectFromServer();

    bool isConnected() const { return activeSocketDescriptor != -1; }

    // The speed the server last sent, as a factor of real speed (1.0 until it
    // sends one): 0.5 is half speed, 2.0 double.
    double getSpeedFactor() const { return opcspeed::speedFactorForLevel(speedLevel); }

    // Frames discarded because the server was not keeping up. A steadily rising
    // count means the receiver, not this program, is the bottleneck.
    unsigned long getDroppedFrameCount() const { return droppedFrameCount; }

    // The largest payload the 16-bit OPC length field can describe.
    static constexpr size_t MAX_PAYLOAD_BYTES = 65535;

private:
    bool ensureConnected();
    void connectToServer();
    bool flushPendingBytes();
    void readServerMessages();
    void queueUnsentTail(const uint8_t* headerBytes, size_t headerSize, const uint8_t* payloadDataPointer,
                         size_t payloadByteSize, size_t bytesAlreadySent);

    std::string serverAddress;
    int serverPort;
    int activeSocketDescriptor;

    // Remainder of a packet that only partially made it into the socket. It must
    // be finished before the next frame starts or the receiver loses sync.
    std::vector<uint8_t> pendingTailBuffer;
    size_t pendingTailOffset;

    // Bytes the server sent, until they make up a whole message.
    std::vector<uint8_t> inboundBuffer;
    int speedLevel;

    std::chrono::steady_clock::time_point nextConnectionAttemptTime;
    unsigned long droppedFrameCount;
    bool oversizedPayloadWarningIssued;
};

// An effect's animation time: real time run at the speed the OPC server sent,
// so the speed slider on the website slows down or speeds up the animation
// while the effect keeps sending at its full frame rate. Each read adds the
// real time since the last read at the speed of that moment, so a change of
// speed changes how fast the time runs without making it jump.
//
//   OPCClient client;
//   EffectClock effectClock(client);
//   while (true) {
//       double animationSeconds = effectClock.elapsedSeconds();  // in place of steady_clock
//       ... draw at animationSeconds, client.sendPixelPayload(...), sleep one frame ...
//   }
class EffectClock {
public:
    explicit EffectClock(const OPCClient& speedSourceClient);

    // Animation seconds since the clock was made; call once per frame. At real
    // speed it is the real time since then, as steady_clock gives it.
    double elapsedSeconds();

    // The speed now, as a factor of real speed: 1.0 is real time.
    double speedFactor() const { return speedSource.getSpeedFactor(); }

    // The real seconds that `animationSeconds` of animation take at the speed
    // now: realSecondsFor(1.0) -> 2.0 at half speed. For timing a wake-up.
    double realSecondsFor(double animationSeconds) const;

private:
    const OPCClient& speedSource;
    std::chrono::steady_clock::time_point lastReadTime;
    double animationSeconds;
};

#endif
