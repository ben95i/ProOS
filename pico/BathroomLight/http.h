// =====================================================================================
// http.h
// BathroomLight: the HTTP server on port 4000. It reads each request, decodes the command in
// its URL ("?<command>,<unused>,<value>~") and hands it to the handler given to
// startHttpServer(), then sends what the handler left as the reply: one line in
// commandReplyOut (replyWithNumber), or many in the body (startBodyReply, appendBody).
// A command that leaves no reply is answered 400 ERR.
// =====================================================================================
#pragma once

#include "common.h"

// ---- command decoder: requests carry "?<command>,<unused>,<value>~" in the URL ----
const uint8_t COMMAND_MESSAGE_LENGTH = 32;
extern char commandReplyOut[COMMAND_MESSAGE_LENGTH + 1];
// runs one decoded command, e.g. ?5,0,200~ -> handler(5, 200)
typedef void (*HttpCommandHandler)(uint16_t command, uint16_t value);

// ---- server ----
void startHttpServer(HttpCommandHandler handler);
void serviceHttpClient();

// ---- reply building, for the command handler ----
void replyWithNumber(int16_t value);
void startBodyReply();
void appendBody(const char *format, ...);
void appendBodyField(const char *label, const char *format, ...);
