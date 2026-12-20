// controlserver.cpp — pixelserver's control API (see controlserver.h)

#include "controlserver.h"

#include <algorithm>
#include <cerrno>
#include <cstring>
#include <iostream>

#include <fcntl.h>
#include <netinet/in.h>
#include <poll.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <unistd.h>

#include "effectspeed.h"
#include "shutdownsignal.h"
#include "textparse.h"

namespace {

constexpr int LISTEN_BACKLOG = 16;
// How often the loop looks for the stop while no request comes, when it has no
// shutdown descriptor to wake it (the self-pipe could not be made).
constexpr int ACCEPT_POLL_TIMEOUT_MS = 200;
// poll()'s timeout for no timeout at all.
constexpr int POLL_WAIT_FOR_EVER = -1;
// A client that connects and then says nothing is dropped after this long, so
// it cannot hold the control API (and with it STOP).
constexpr int CLIENT_TIMEOUT_SECONDS = 2;
// The longest request line taken: a 2048-byte message, URL-encoded, fits.
constexpr size_t MAX_REQUEST_BYTES = 16384;
constexpr size_t READ_CHUNK_BYTES = 4096;

// The value of one hex digit, or -1: hexDigitValue('b') -> 11
int hexDigitValue(char hexCharacter) {
    if (hexCharacter >= '0' && hexCharacter <= '9') {
        return hexCharacter - '0';
    }
    if (hexCharacter >= 'a' && hexCharacter <= 'f') {
        return hexCharacter - 'a' + 10;
    }
    if (hexCharacter >= 'A' && hexCharacter <= 'F') {
        return hexCharacter - 'A' + 10;
    }
    return -1;
}

// Decodes URL encoding: decodeUrlText("Hi+there%21") -> "Hi there!". A % not
// followed by two hex digits is kept as it is.
std::string decodeUrlText(const std::string& encodedText) {
    std::string decodedText;
    decodedText.reserve(encodedText.size());
    for (size_t characterIndex = 0; characterIndex < encodedText.size(); ++characterIndex) {
        char character = encodedText[characterIndex];
        if (character == '+') {
            decodedText.push_back(' ');
            continue;
        }
        bool hasTwoMore = (characterIndex + 2) < encodedText.size();
        if (character == '%' && hasTwoMore == true) {
            int highDigit = hexDigitValue(encodedText[characterIndex + 1]);
            int lowDigit = hexDigitValue(encodedText[characterIndex + 2]);
            if (highDigit >= 0 && lowDigit >= 0) {
                int byteValue = (highDigit * 16) + lowDigit;
                decodedText.push_back(static_cast<char>(byteValue));
                characterIndex = characterIndex + 2;
                continue;
            }
        }
        decodedText.push_back(character);
    }
    return decodedText;
}

// Splits a query into decoded parameters: "name=maze&speed=10" ->
// { "name": "maze", "speed": "10" }. A name given twice keeps its first value.
std::map<std::string, std::string> parseQuery(const std::string& queryText) {
    std::map<std::string, std::string> parameters;
    size_t partStart = 0;
    while (partStart <= queryText.size()) {
        size_t partEnd = queryText.find('&', partStart);
        if (partEnd == std::string::npos) {
            partEnd = queryText.size();
        }
        std::string part = queryText.substr(partStart, partEnd - partStart);
        if (part.empty() == false) {
            size_t equalsPosition = part.find('=');
            std::string name = part.substr(0, equalsPosition);
            std::string value;
            if (equalsPosition != std::string::npos) {
                value = part.substr(equalsPosition + 1);
            }
            parameters.emplace(decodeUrlText(name), decodeUrlText(value));
        }
        partStart = partEnd + 1;
    }
    return parameters;
}

// A non-blocking TCP socket listening on `hostOrderAddress` (INADDR_LOOPBACK)
// and `port`, or -1, having said why: createListenSocket(INADDR_LOOPBACK, 7892, 16)
int createListenSocket(uint32_t hostOrderAddress, uint16_t port, int backlog) {
    const int listenSocket = socket(AF_INET, SOCK_STREAM, 0);
    if (listenSocket < 0) {
        std::cerr << "socket() failed: " << std::strerror(errno) << "\n";
        return -1;
    }

    int reuseEnabled = 1;
    setsockopt(listenSocket, SOL_SOCKET, SO_REUSEADDR, &reuseEnabled, sizeof(reuseEnabled));

    sockaddr_in address{};
    address.sin_family = AF_INET;
    address.sin_port = htons(port);
    address.sin_addr.s_addr = htonl(hostOrderAddress);

    if (bind(listenSocket, reinterpret_cast<sockaddr*>(&address), sizeof(address)) < 0) {
        std::cerr << "bind(" << port << ") failed: " << std::strerror(errno) << "\n";
        close(listenSocket);
        return -1;
    }
    if (listen(listenSocket, backlog) < 0) {
        std::cerr << "listen(" << port << ") failed: " << std::strerror(errno) << "\n";
        close(listenSocket);
        return -1;
    }

    const int currentFlags = fcntl(listenSocket, F_GETFL, 0);
    if (currentFlags >= 0) {
        fcntl(listenSocket, F_SETFL, currentFlags | O_NONBLOCK);
    }
    return listenSocket;
}

// The HTTP reason phrase for a status: reasonPhrase(404) -> "Not Found"
const char* reasonPhrase(int statusCode) {
    if (statusCode == 200) {
        return "OK";
    }
    if (statusCode == 400) {
        return "Bad Request";
    }
    if (statusCode == 404) {
        return "Not Found";
    }
    return "Error";
}

// Writes all of `text` to a client, within its send timeout.
void sendText(int clientSocket, const std::string& text) {
    size_t sentBytes = 0;
    while (sentBytes < text.size()) {
        ssize_t written = send(clientSocket, text.data() + sentBytes, text.size() - sentBytes, MSG_NOSIGNAL);
        if (written < 0 && errno == EINTR) {
            continue;
        }
        if (written <= 0) {
            return;
        }
        sentBytes = sentBytes + static_cast<size_t>(written);
    }
}

}  // namespace

ControlServer::ControlServer(EffectRunner& runner, PixelLevels& levelTarget, FrameStore& outputFrameStore)
    : effectRunner(runner), levels(levelTarget), frameStore(outputFrameStore) {}

ControlServer::~ControlServer() {
    if (listenSocket >= 0) {
        ::close(listenSocket);
    }
}

bool ControlServer::listenOn(uint16_t port) {
    // Loopback only: the one caller is ledparser.js on this same host.
    listenSocket = createListenSocket(INADDR_LOOPBACK, port, LISTEN_BACKLOG);
    return listenSocket >= 0;
}

void ControlServer::serve() {
    // The shutdown descriptor wakes the wait the moment a stop is asked for, so
    // the loop sleeps until a request or the stop comes.
    const int shutdownDescriptor = shutdownWakeDescriptor();
    pollfd watchedDescriptors[2] = {{listenSocket, POLLIN, 0}, {shutdownDescriptor, POLLIN, 0}};
    nfds_t watchedCount = 2;
    int pollTimeout = POLL_WAIT_FOR_EVER;
    if (shutdownDescriptor < 0) {
        watchedCount = 1;
        pollTimeout = ACCEPT_POLL_TIMEOUT_MS;
    }
    while (isShutdownRequested() == false) {
        watchedDescriptors[0].revents = 0;
        int readyCount = poll(watchedDescriptors, watchedCount, pollTimeout);
        bool isRequestWaiting = (watchedDescriptors[0].revents & POLLIN) != 0;
        if (readyCount <= 0 || isRequestWaiting == false) {
            continue;
        }
        int clientSocket = accept(listenSocket, nullptr, nullptr);
        if (clientSocket < 0) {
            continue;
        }
        answerClient(clientSocket);
    }
}

void ControlServer::answerClient(int clientSocket) {
    // The listening socket is non-blocking; the client is read blocking, within
    // its timeout.
    int socketFlags = fcntl(clientSocket, F_GETFL, 0);
    if (socketFlags >= 0) {
        fcntl(clientSocket, F_SETFL, socketFlags & ~O_NONBLOCK);
    }
    timeval clientTimeout;
    clientTimeout.tv_sec = CLIENT_TIMEOUT_SECONDS;
    clientTimeout.tv_usec = 0;
    setsockopt(clientSocket, SOL_SOCKET, SO_RCVTIMEO, &clientTimeout, sizeof(clientTimeout));
    setsockopt(clientSocket, SOL_SOCKET, SO_SNDTIMEO, &clientTimeout, sizeof(clientTimeout));

    // Only the request line is needed.
    std::string requestText;
    char readChunk[READ_CHUNK_BYTES];
    while (requestText.find("\r\n") == std::string::npos && requestText.size() < MAX_REQUEST_BYTES) {
        ssize_t bytesRead = recv(clientSocket, readChunk, sizeof(readChunk), 0);
        if (bytesRead < 0 && errno == EINTR) {
            continue;
        }
        if (bytesRead <= 0) {
            break;
        }
        requestText.append(readChunk, static_cast<size_t>(bytesRead));
    }

    Reply reply;
    size_t lineEnd = requestText.find("\r\n");
    std::string requestLine = requestText.substr(0, lineEnd);
    const std::string getPrefix = "GET ";
    size_t protocolPosition = requestLine.rfind(" HTTP/");
    bool isGetRequest = requestLine.compare(0, getPrefix.size(), getPrefix) == 0;
    if (lineEnd == std::string::npos || isGetRequest == false || protocolPosition == std::string::npos ||
        protocolPosition < getPrefix.size()) {
        reply.statusCode = 400;
        reply.body = "Malformed request\n";
    } else {
        std::string target = requestLine.substr(getPrefix.size(), protocolPosition - getPrefix.size());
        size_t queryStart = target.find('?');
        std::string path = target.substr(0, queryStart);
        std::string queryText;
        if (queryStart != std::string::npos) {
            queryText = target.substr(queryStart + 1);
        }
        reply = route(path, parseQuery(queryText));
    }

    std::string responseText = "HTTP/1.1 " + std::to_string(reply.statusCode) + " " + reasonPhrase(reply.statusCode);
    responseText += "\r\nContent-Type: " + reply.contentType;
    responseText += "\r\nContent-Length: " + std::to_string(reply.body.size());
    responseText += "\r\nConnection: close\r\nCache-Control: no-store\r\n\r\n";
    responseText += reply.body;
    sendText(clientSocket, responseText);
    ::close(clientSocket);
}

ControlServer::Reply ControlServer::route(const std::string& path,
                                          const std::map<std::string, std::string>& parameters) {
    Reply reply;
    // A level's parameter always means a write, whatever the path, as on the
    // old proxies: /brightness?b=100 sets rather than reads.
    bool hasLevelWrite = parameters.count("b") > 0 || parameters.count("s") > 0;
    if (hasLevelWrite == true) {
        return setLevels(parameters);
    }

    int brightness = levels.brightness.load(std::memory_order_relaxed);
    int speed = levels.speed.load(std::memory_order_relaxed);
    if (path == "/brightness") {
        reply.body = std::to_string(brightness);
    } else if (path == "/speed") {
        reply.body = std::to_string(speed);
    } else if (path == "/levels") {
        reply.body = std::to_string(brightness) + "~" + std::to_string(speed);
    } else if (path == "/status") {
        reply.contentType = "application/json";
        reply.body = effectRunner.statusJson();
    } else if (path == "/play") {
        std::map<std::string, std::string> effectValues = parameters;
        std::string effectName;
        auto nameEntry = effectValues.find("name");
        if (nameEntry != effectValues.end()) {
            effectName = nameEntry->second;
            effectValues.erase(nameEntry);
        }
        reply.body = effectRunner.play(effectName, EffectArguments(effectValues));
    } else if (path == "/color") {
        auto hexEntry = parameters.find("hex");
        std::string hexColor;
        if (hexEntry != parameters.end()) {
            hexColor = hexEntry->second;
        }
        reply.body = effectRunner.showColor(hexColor);
    } else if (path == "/pause") {
        reply.body = effectRunner.pause();
    } else if (path == "/stop") {
        reply.body = effectRunner.stop();
    } else {
        reply.statusCode = 404;
        reply.body = "Not Found\n";
    }
    return reply;
}

ControlServer::Reply ControlServer::setLevels(const std::map<std::string, std::string>& parameters) {
    Reply reply;
    auto brightnessEntry = parameters.find("b");
    auto speedEntry = parameters.find("s");
    int brightnessLevel = 0;
    int speedLevel = 0;
    bool isBrightnessValid = (brightnessEntry == parameters.end()) || parseWholeNumber(brightnessEntry->second, brightnessLevel);
    bool isSpeedValid = (speedEntry == parameters.end()) || parseWholeNumber(speedEntry->second, speedLevel);
    if (isBrightnessValid == false || isSpeedValid == false) {
        reply.statusCode = 400;
        reply.body = "Invalid Value\n";
        return reply;
    }
    if (brightnessEntry != parameters.end()) {
        levels.brightness.store(std::clamp(brightnessLevel, 0, 255), std::memory_order_relaxed);
    }
    if (speedEntry != parameters.end()) {
        levels.speed.store(effectspeed::clampSpeedLevel(speedLevel), std::memory_order_relaxed);
    }
    // The output sleeps while idle, so it is told the levels moved.
    frameStore.wakeOutput();
    reply.body = "OK\n";
    return reply;
}
