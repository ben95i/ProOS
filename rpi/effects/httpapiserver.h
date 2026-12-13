#ifndef HTTP_API_SERVER_H
#define HTTP_API_SERVER_H

#include <atomic>
#include <chrono>
#include <functional>
#include <memory>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

// Small single-purpose HTTP endpoint exposing named 0-255 levels: the OPC
// servers give it their brightness and their effect speed.
//
//   GET /brightness   -> current brightness as plain text
//   GET /speed        -> current speed level as plain text
//   ...?b=<0-255>     -> set the brightness, whatever the path
//   ...?s=<0-255>     -> set the speed level, whatever the path
//
// A level's query parameter always means a write, so /brightness?b=100 sets
// rather than reads. Writes to each level are rate limited to one every
// rateLimitMilliseconds and get 429 if they arrive sooner; one level's writes
// never hold up another's, so two sliders can be dragged at once. Reads are not
// limited, since they only take an atomic load and rejecting them would make a
// polling UI throttle its own slider.
class HttpApiServer {
public:
    using GetLevelFunction = std::function<int()>;
    using SetLevelFunction = std::function<void(int)>;

    HttpApiServer(int targetPort, int rateLimitMilliseconds);
    ~HttpApiServer();

    HttpApiServer(const HttpApiServer&) = delete;
    HttpApiServer& operator=(const HttpApiServer&) = delete;

    // Adds a level, read at GET /<levelName> and written by <parameterName>=:
    //   addLevel("brightness", "b", getBrightness, setBrightness);
    // Call before startServer(). The callbacks are read from worker threads, so
    // adding a level to a running server would race with a request in flight.
    void addLevel(const std::string& levelName, const std::string& parameterName,
                  GetLevelFunction getCallback, SetLevelFunction setCallback);

    void startServer();

    // Joins the listener and every outstanding request thread. Safe to call
    // more than once, and called by the destructor.
    void stopServer();

private:
    // A request worker plus the flag it raises on the way out, so the listener
    // can join finished workers without blocking on live ones.
    struct ClientWorker {
        std::thread thread;
        std::shared_ptr<std::atomic<bool>> finished;
    };

    // One level: its read route, its write parameter, its callbacks, and when
    // it was last written (guarded by rateLimitMutex).
    struct LevelControl {
        std::string readRoute;      // "GET /brightness"
        std::string parameterName;  // "b"
        GetLevelFunction onGet;
        SetLevelFunction onSet;
        std::chrono::time_point<std::chrono::steady_clock> lastWriteTime;
    };

    void listenForConnections();
    void processClientRequest(int clientSocketDescriptor);
    bool readRequest(int clientSocketDescriptor, std::string& request) const;
    void reapFinishedWorkers(bool joinAll);
    void writeLevel(int clientSocketDescriptor, LevelControl& levelControl,
                    const std::string& rawValue);

    int serverPort;
    std::chrono::milliseconds rateLimitDuration;
    std::atomic<bool> isServerRunning;

    std::vector<LevelControl> levelControls;
    std::mutex rateLimitMutex;

    std::thread listenerThread;
    std::mutex clientWorkerMutex;
    std::vector<ClientWorker> clientWorkers;
};

#endif  // HTTP_API_SERVER_H
