// =====================================================================================
// http.cpp
// BathroomLight: the HTTP server, the command decoder and the reply buffers. See http.h.
// =====================================================================================
#include <WiFi.h>
#include <stdarg.h>

#include "http.h"
#include "log.h"

// ---- web server ----
const uint16_t HTTP_SERVER_PORT = 4000;
static WiFiServer httpServer(HTTP_SERVER_PORT);

// ---- command decoder: requests carry "?<command>,<unused>,<value>~" in the URL ----
const uint8_t COMMAND_FIELD_MAX_DIGITS = 4; // 4 digits so ranges up to 1100 cm fit
const char COMMAND_FRAME_START = '?';
const char COMMAND_FRAME_END = '~';
const char COMMAND_FIELD_DELIMITER = ',';
const uint8_t COMMAND_FIRST_FIELD_START = 0;
const uint8_t COMMAND_VALUE_DELIMITER_OCCURRENCE = 2; // the value follows the second delimiter
const uint8_t COMMAND_DELIMITER_NOT_FOUND = 0;        // the second delimiter can never be at position 0
static char commandMessageIn[COMMAND_MESSAGE_LENGTH + 1];
char commandReplyOut[COMMAND_MESSAGE_LENGTH + 1];
static uint16_t commandFramePosition = 0;
static bool commandFrameReading = false;
static HttpCommandHandler commandHandler = nullptr; // the handler given to startHttpServer()

// ---- HTTP buffers ----
const uint8_t HTTP_REQUEST_BUFFER_SIZE = 255;
const uint16_t HTTP_CLIENT_TIMEOUT_MS = 1000; // client inactivity timeout
const uint16_t HTTP_BODY_BUFFER_SIZE = 6144;  // multi-line replies (log, status)
const uint8_t HTTP_LINE_ENDING_LENGTH = 1;    // the newline sent after every reply body
static char httpRequestBuffer[HTTP_REQUEST_BUFFER_SIZE];
static char httpBodyBuffer[HTTP_BODY_BUFFER_SIZE];
static uint16_t httpBodyLength = 0;
static bool httpReplyUsesBody = false; // true when the reply is in httpBodyBuffer instead of commandReplyOut

// ==== HTTP reply text ====

// Starts a multi-line reply in httpBodyBuffer, replacing the single-value reply.
void startBodyReply() {
  httpBodyLength = 0;
  httpBodyBuffer[0] = NULL_TERMINATOR;
  httpReplyUsesBody = true;
}

// Appends printf-style text, given as a va_list, to the multi-line reply; text that does
// not fit is cut off. The length is summed in 32 bits so it can never wrap around.
static void appendBodyFormatted(const char *format, va_list arguments) {
  uint16_t lastUsableIndex = HTTP_BODY_BUFFER_SIZE - 1;
  if (httpBodyLength >= lastUsableIndex) {
    return;
  }
  char *writePosition = httpBodyBuffer + httpBodyLength;
  size_t spaceRemaining = HTTP_BODY_BUFFER_SIZE - httpBodyLength;
  int charactersWritten = vsnprintf(writePosition, spaceRemaining, format, arguments);
  if (charactersWritten > 0) {
    uint32_t extendedLength = (uint32_t)httpBodyLength + (uint32_t)charactersWritten;
    if (extendedLength > lastUsableIndex) {
      extendedLength = lastUsableIndex;
    }
    httpBodyLength = (uint16_t)extendedLength;
  }
}

// Appends printf-style text to the multi-line reply.
void appendBody(const char *format, ...) {
  va_list arguments;
  va_start(arguments, format);
  appendBodyFormatted(format, arguments);
  va_end(arguments);
}

// Appends a status line: the label padded to 21 characters, then the value. Indented lines
// put their two spaces at the start of the label.
void appendBodyField(const char *label, const char *format, ...) {
  appendBody("%-21s", label);
  va_list arguments;
  va_start(arguments, format);
  appendBodyFormatted(format, arguments);
  va_end(arguments);
}

// Sets a single number as the reply.
void replyWithNumber(int16_t value) {
  snprintf(commandReplyOut, sizeof(commandReplyOut), "%d", value);
}

// ==== command decoder ====

// Returns the position of the given delimiter occurrence (1 = first) in the command message,
// or COMMAND_DELIMITER_NOT_FOUND when the message has fewer delimiters.
static uint8_t findCommandDelimiter(uint8_t occurrence) {
  uint8_t delimitersSeen = 0;
  for (uint8_t position = 0; position < COMMAND_MESSAGE_LENGTH; position++) {
    char character = commandMessageIn[position];
    if (character == NULL_TERMINATOR) {
      break;
    }
    if (character == COMMAND_FIELD_DELIMITER) {
      delimitersSeen = delimitersSeen + 1;
      if (delimitersSeen == occurrence) {
        return position;
      }
    }
  }
  return COMMAND_DELIMITER_NOT_FOUND;
}

// Parses the number in the field starting at startPosition. The field ends at a delimiter,
// the end of the message or after COMMAND_FIELD_MAX_DIGITS characters.
static uint16_t parseCommandField(uint8_t startPosition) {
  char fieldText[COMMAND_FIELD_MAX_DIGITS + 1];
  uint8_t fieldLength = 0;
  uint8_t readPosition = startPosition;
  while (fieldLength < COMMAND_FIELD_MAX_DIGITS) {
    // bounds guard: the message is always terminated before its buffer ends
    bool insideMessage = (readPosition < COMMAND_MESSAGE_LENGTH);
    if (!insideMessage) {
      break;
    }
    char character = commandMessageIn[readPosition];
    bool reachedDelimiter = (character == COMMAND_FIELD_DELIMITER);
    bool reachedEnd = (character == NULL_TERMINATOR);
    if (reachedDelimiter || reachedEnd) {
      break;
    }
    fieldText[fieldLength] = character;
    fieldLength = fieldLength + 1;
    readPosition = readPosition + 1;
  }
  fieldText[fieldLength] = NULL_TERMINATOR;
  int parsedNumber = atoi(fieldText);
  uint16_t fieldValue = (uint16_t)parsedNumber;
  return fieldValue;
}

// Decodes "<command>,<unused>,<value>" and runs it; messages with fewer than two delimiters
// are logged and ignored.
static void decodeCommandMessage() {
  uint8_t valueDelimiterPosition = findCommandDelimiter(COMMAND_VALUE_DELIMITER_OCCURRENCE);
  bool enoughDelimiters = (valueDelimiterPosition != COMMAND_DELIMITER_NOT_FOUND);
  if (!enoughDelimiters) {
    logMessage("invalid command frame: %s", commandMessageIn);
    return;
  }
  uint16_t command = parseCommandField(COMMAND_FIRST_FIELD_START);
  uint8_t valueStartPosition = valueDelimiterPosition + 1;
  uint16_t value = parseCommandField(valueStartPosition);
  bool handlerSet = (commandHandler != nullptr);
  if (handlerSet) {
    commandHandler(command, value);
  }
}

// Collects the characters between '?' and '~' and decodes the message at the closing '~'.
// Characters beyond the message buffer are dropped.
static void processCommandCharacter(char receivedCharacter) {
  if (!commandFrameReading) {
    bool frameStarts = (receivedCharacter == COMMAND_FRAME_START);
    if (frameStarts) {
      commandFrameReading = true;
      commandFramePosition = 0;
    }
    return;
  }
  bool frameEnds = (receivedCharacter == COMMAND_FRAME_END);
  if (frameEnds) {
    commandMessageIn[commandFramePosition] = NULL_TERMINATOR;
    commandFrameReading = false;
    decodeCommandMessage();
    return;
  }
  bool isFrameStart = (receivedCharacter == COMMAND_FRAME_START);
  uint16_t lastStorablePosition = COMMAND_MESSAGE_LENGTH - 1;
  bool hasSpace = (commandFramePosition < lastStorablePosition);
  if (!isFrameStart && hasSpace) {
    commandMessageIn[commandFramePosition] = receivedCharacter;
    commandFramePosition = commandFramePosition + 1;
  }
}

// ==== HTTP server ====

// Writes a complete HTTP response with a plain-text body followed by a newline.
static void sendHttpResponse(WiFiClient &client, const char *status, const char *body) {
  size_t bodyLength = strlen(body);
  size_t contentLength = bodyLength + HTTP_LINE_ENDING_LENGTH;
  client.print("HTTP/1.1 ");
  client.println(status);
  client.println("Content-Type: text/plain");
  client.print("Content-Length: ");
  client.println(contentLength);
  client.println("Connection: close");
  client.println();
  client.print(body);
  client.print(NEW_LINE);
  client.flush(); // wait for the response to leave before the connection closes
}

// Decodes the command in the request line and replies. Every request starts with a clean
// decoder and an empty reply, so a half-received frame or an old result never leaks into it.
// Only the request line is parsed: headers such as Referer may also contain '?'.
static void handleHttpRequest(WiFiClient &client, uint8_t requestLength) {
  commandFrameReading = false;
  commandReplyOut[0] = NULL_TERMINATOR;
  httpReplyUsesBody = false;
  for (uint8_t position = 0; position < requestLength; position++) {
    char character = httpRequestBuffer[position];
    bool endOfRequestLine = (character == CARRIAGE_RETURN) || (character == NEW_LINE) || (character == NULL_TERMINATOR);
    if (endOfRequestLine) {
      break;
    }
    processCommandCharacter(character);
  }
  bool noValidCommand = (commandReplyOut[0] == NULL_TERMINATOR);
  if (httpReplyUsesBody) {
    sendHttpResponse(client, "200 OK", httpBodyBuffer);
  } else if (noValidCommand) {
    sendHttpResponse(client, "400 Bad Request", "ERR");
  } else {
    sendHttpResponse(client, "200 OK", commandReplyOut);
  }
}

// Reads the request headers into httpRequestBuffer until the blank line that ends them;
// characters beyond the buffer are dropped. Returns true when a complete request arrived,
// false when the client disconnected or stalled for HTTP_CLIENT_TIMEOUT_MS.
static bool readHttpRequest(WiFiClient &client, uint8_t &requestLength) {
  requestLength = 0;
  bool lineIsBlank = true;
  uint32_t lastActivityMs = millis();
  while (client.connected()) {
    uint32_t msSinceActivity = millis() - lastActivityMs;
    bool timedOut = (msSinceActivity > HTTP_CLIENT_TIMEOUT_MS);
    if (timedOut) {
      return false;
    }
    if (!client.available()) {
      continue;
    }
    int receivedValue = client.read();
    char receivedCharacter = (char)receivedValue;
    lastActivityMs = millis();
    uint8_t lastStorablePosition = HTTP_REQUEST_BUFFER_SIZE - 1;
    bool bufferHasSpace = (requestLength < lastStorablePosition);
    if (bufferHasSpace) {
      httpRequestBuffer[requestLength] = receivedCharacter;
      requestLength = requestLength + 1;
    }
    // the headers end with a blank line (\r\n followed by another \r\n)
    bool isNewLine = (receivedCharacter == NEW_LINE);
    if (isNewLine && lineIsBlank) {
      return true;
    }
    if (isNewLine) {
      lineIsBlank = true;
    } else if (receivedCharacter != CARRIAGE_RETURN) {
      lineIsBlank = false;
    }
  }
  return false;
}

// Starts the server and sets the function that runs each decoded command:
// startHttpServer(runCommand). Call it once, after Wi-Fi has been started.
void startHttpServer(HttpCommandHandler handler) {
  commandHandler = handler;
  httpServer.begin();
}

// Serves one waiting HTTP client, if any: reads its request, replies, and closes it.
void serviceHttpClient() {
  WiFiClient client = httpServer.accept();
  if (!client) {
    return;
  }
  client.setNoDelay(true); // disable Nagle's algorithm
  uint8_t requestLength = 0;
  bool requestComplete = readHttpRequest(client, requestLength);
  if (requestComplete) {
    handleHttpRequest(client, requestLength);
  }
  client.stop();
}
