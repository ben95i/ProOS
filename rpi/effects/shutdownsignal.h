// shutdownsignal.h — pixelserver's stop: SIGTERM (systemd's stop) or SIGINT
//
// The handlers set one flag, which the control server and the output read to
// end their loops, and make shutdownWakeDescriptor() readable, so the control
// server's poll() wakes at once whichever thread the signal landed on; main()
// then stops the output and the effect in turn.
//
//   installShutdownHandlers();                      // once, at start
//   pollfd watched[2] = {{listenSocket, POLLIN, 0}, {shutdownWakeDescriptor(), POLLIN, 0}};
//   while (isShutdownRequested() == false) { poll(watched, 2, timeout); ... }

#pragma once

// Installs the SIGTERM and SIGINT handlers, without SA_RESTART so a blocking
// call returns EINTR, and ignores SIGPIPE (a client gone mid-answer).
void installShutdownHandlers();

// True once SIGTERM or SIGINT has come, or requestShutdown() was called.
bool isShutdownRequested();

// Asks for the stop, as the signals do.
void requestShutdown();

// A descriptor that turns readable when the stop is asked for, for poll();
// -1 before installShutdownHandlers().
int shutdownWakeDescriptor();
