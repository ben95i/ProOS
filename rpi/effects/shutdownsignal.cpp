// shutdownsignal.cpp — pixelserver's stop (see shutdownsignal.h)

#include "shutdownsignal.h"

#include <atomic>
#include <cerrno>
#include <csignal>

#include <fcntl.h>
#include <unistd.h>

namespace {

// Lock-free, so the signal handler may set it.
std::atomic<bool> isStopRequested{false};

// The self-pipe: the handler writes a byte to its end, poll() watches the other.
int wakeReadDescriptor = -1;
int wakeWriteDescriptor = -1;

// Sets the flag and makes the wake descriptor readable. Only async-signal-safe
// calls, as the signal handler runs it; a full pipe is already readable.
void markStopRequested() {
    isStopRequested.store(true, std::memory_order_relaxed);
    if (wakeWriteDescriptor >= 0) {
        const char wakeByte = 1;
        ssize_t writtenBytes = write(wakeWriteDescriptor, &wakeByte, 1);
        (void)writtenBytes;
    }
}

// The SIGTERM and SIGINT handler.
extern "C" void handleTerminationSignal(int) {
    const int savedErrno = errno;
    markStopRequested();
    errno = savedErrno;
}

// Makes `descriptor` non-blocking and closed on exec.
void prepareWakeDescriptor(int descriptor) {
    const int statusFlags = fcntl(descriptor, F_GETFL, 0);
    if (statusFlags >= 0) {
        fcntl(descriptor, F_SETFL, statusFlags | O_NONBLOCK);
    }
    fcntl(descriptor, F_SETFD, FD_CLOEXEC);
}

}  // namespace

void installShutdownHandlers() {
    int pipeDescriptors[2] = {-1, -1};
    if (pipe(pipeDescriptors) == 0) {
        prepareWakeDescriptor(pipeDescriptors[0]);
        prepareWakeDescriptor(pipeDescriptors[1]);
        wakeReadDescriptor = pipeDescriptors[0];
        wakeWriteDescriptor = pipeDescriptors[1];
    }

    struct sigaction terminationAction {};
    terminationAction.sa_handler = handleTerminationSignal;
    sigemptyset(&terminationAction.sa_mask);
    terminationAction.sa_flags = 0;  // no SA_RESTART: blocking calls return EINTR
    sigaction(SIGINT, &terminationAction, nullptr);
    sigaction(SIGTERM, &terminationAction, nullptr);

    struct sigaction ignoreAction {};
    ignoreAction.sa_handler = SIG_IGN;
    sigemptyset(&ignoreAction.sa_mask);
    sigaction(SIGPIPE, &ignoreAction, nullptr);
}

bool isShutdownRequested() {
    return isStopRequested.load(std::memory_order_relaxed);
}

void requestShutdown() {
    markStopRequested();
}

int shutdownWakeDescriptor() {
    return wakeReadDescriptor;
}
