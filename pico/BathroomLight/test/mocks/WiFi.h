// =====================================================================================
// test/mocks/WiFi.h
// Host stand-in for the arduino-pico WiFi library: a simulated access point, the clients of
// the firmware's HTTP server and the Automate time server the firmware connects to (see
// sim_hal.cpp). Only the calls the BathroomLight firmware makes are provided.
// =====================================================================================
#pragma once

#include <Arduino.h>
#include <memory>

enum wl_status_t {
  WL_IDLE_STATUS = 0,
  WL_CONNECTED = 3,
  WL_DISCONNECTED = 6
};

enum WiFiMode_t {
  WIFI_OFF = 0,
  WIFI_STA = 1
};

class IPAddress {
 public:
  IPAddress(uint8_t first, uint8_t second, uint8_t third, uint8_t fourth);
  String toString() const;

 private:
  uint8_t octets[4];
};

class WiFiClass {
 public:
  void mode(WiFiMode_t wifiMode);
  void setHostname(const char *name);
  int begin(const char *networkName, const char *password);
  wl_status_t status();
  IPAddress localIP();
  int32_t RSSI();
  void disconnect();
};
extern WiFiClass WiFi;

// One TCP connection of the simulator (sim.h). A WiFiClient is a handle to it, so a copy of a
// client, as WiFiServer::accept() returns, is the same connection.
struct SimConnection;

class WiFiClient {
 public:
  WiFiClient();
  explicit WiFiClient(std::shared_ptr<SimConnection> simConnection);
  int connect(const char *host, uint16_t port);
  void setTimeout(unsigned long timeoutMs);
  void setNoDelay(bool noDelay);
  bool connected();
  int available();
  int read();
  void print(const char *text);
  void print(char character);
  void println();
  void println(const char *text);
  void println(size_t number);
  void flush();
  void stop();
  explicit operator bool() const;

 private:
  std::shared_ptr<SimConnection> connection;
};

class WiFiServer {
 public:
  explicit WiFiServer(uint16_t serverPort);
  void begin();
  WiFiClient accept();

 private:
  uint16_t port;
};

// CYW43 power management (the firmware turns power saving off)
struct cyw43_t {
  uint32_t powerManagement;
};
extern cyw43_t cyw43_state;
const uint32_t CYW43_DEFAULT_PM = 0xA11142;
int cyw43_wifi_pm(cyw43_t *state, uint32_t powerManagement);
