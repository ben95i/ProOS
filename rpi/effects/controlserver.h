// controlserver.h — pixelserver's control API, for ledparser.js
//
// Plain HTTP GET on 127.0.0.1:7892, one request at a time on the main thread,
// so commands never overlap. Every answer is text, and /status JSON:
//
//   /brightness                  -> 175            the brightness, 0-255
//   /speed                       -> 255            the effect speed, 0-255 (255 real speed)
//   /levels                      -> 175~255        both, brightness first
//   /set?b=<n>  /set?s=<n>       -> OK             set either or both (any path)
//   /status                      -> {"effect":"maze","state":"active","color":null,"brightness":175,"speed":255}
//   /play?name=<n>[&<arg>=<v>]   -> Binary Effect: maze   a video or an effect, with its arguments
//   /color?hex=RRGGBB            -> Set Color to #: RRGGBB
//   /pause                       -> paused
//   /stop                        -> stopped
//
// Values are URL-encoded (%XX, and + for a space).

#pragma once

#include <cstdint>
#include <map>
#include <string>

#include "effectrunner.h"
#include "framestore.h"

class ControlServer {
public:
    // Serves `effectRunner`'s commands and sets `levels`, waking the output
    // through `frameStore` when one changes.
    ControlServer(EffectRunner& effectRunner, PixelLevels& levels, FrameStore& frameStore);
    ~ControlServer();

    ControlServer(const ControlServer&) = delete;
    ControlServer& operator=(const ControlServer&) = delete;

    // Listens on 127.0.0.1:`port`. False when the port cannot be had.
    bool listenOn(uint16_t port);

    // Answers requests until isShutdownRequested() (shutdownsignal.h).
    void serve();

private:
    // One answer: its HTTP status, its type and its text.
    struct Reply {
        int statusCode = 200;
        std::string contentType = "text/plain";
        std::string body;
    };

    // Reads one request from a client, answers it and closes the connection.
    void answerClient(int clientSocket);

    // The answer to a request for `path` with its decoded query parameters.
    Reply route(const std::string& path, const std::map<std::string, std::string>& parameters);

    // Sets the brightness and the speed a request names (b=, s=).
    Reply setLevels(const std::map<std::string, std::string>& parameters);

    EffectRunner& effectRunner;
    PixelLevels& levels;
    FrameStore& frameStore;
    int listenSocket = -1;
};
