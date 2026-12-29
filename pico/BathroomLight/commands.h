// =====================================================================================
// commands.h
// BathroomLight: the API commands. runCommand() is the handler given to the HTTP server
// (startHttpServer): it runs one decoded command and leaves its reply for the server to send.
// Every command number and value is listed in "BathroomLight API Command Reference.md".
// =====================================================================================
#pragma once

#include "common.h"

void runCommand(uint16_t command, uint16_t value);
