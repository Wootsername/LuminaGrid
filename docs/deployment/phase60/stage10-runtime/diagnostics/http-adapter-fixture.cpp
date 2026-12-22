#define LUMINAGRID_NATIVE_TEST_HOST 1
#include <cassert>
#include <cstdint>
#include <cstring>
#include <iostream>
#include <string>
#include "CellularTransport.h"

static uint32_t testNow = 0;
static uint32_t millis() { return testNow; }
static void delay(uint32_t amount) { testNow += amount; }

struct FakeSocket {
  uint32_t deadline = 0;
  bool armed = false;
  bool disarmed = false;
  void armDeadline(uint32_t start, uint32_t budget, lg22::LocalControlKeepAlive *) {
    armed = true;
    deadline = start + budget;
  }
  void disarmDeadline() { armed = false; disarmed = true; }
  bool deadlineTimedOut() const { return armed && testNow >= deadline; }
};

struct FakeTls {
  FakeSocket &socket;
  std::string response;
  size_t offset = 0;
  uint32_t acceptanceDelay = 0;
  uint32_t responseAt = 0;
  uint32_t closeAt = 60000;
  unsigned writes = 0;
  bool shortWrite = false;
  bool failedWrite = false;
  int error = 0;
  explicit FakeTls(FakeSocket &value) : socket(value) {}
  size_t write(const uint8_t *, size_t count) {
    ++writes;
    testNow += acceptanceDelay;
    if (socket.deadlineTimedOut() || failedWrite) return 0;
    return shortWrite ? count / 2 : count;
  }
  int available() const {
    return !socket.deadlineTimedOut() && testNow >= responseAt && offset < response.size() ? 1 : 0;
  }
  int read() { return offset < response.size() ? static_cast<unsigned char>(response[offset++]) : -1; }
  int getWriteError() const { return error; }
  bool connected() const { return testNow < closeAt && !socket.deadlineTimedOut(); }
};

class Adapter {
public:
  FakeSocket tcpClient_;
  FakeTls sslClient_;
  int lastStageCode_ = -1;
  char lastStageDetail_[80]{};
  Adapter() : sslClient_(tcpClient_) { testNow = 0; }
  // The runner substitutes the exact frozen Node 2 method below before compiling.
  /* FROZEN_HTTP_METHOD */
};

static std::string completeResponse() {
  return "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 2\r\n\r\n{}";
}

static lg22::ModemStatus exchange(Adapter &adapter, lg8::HttpResponse &response) {
  const std::string request(300, 'x');
  return adapter.writeAndReadHttp(request.data(), request.size(), response, 20000, 0, nullptr);
}

int main() {
  {
    Adapter a;
    a.sslClient_.acceptanceDelay = 500;
    a.sslClient_.responseAt = 1600;
    a.sslClient_.response = completeResponse();
    lg8::HttpResponse response;
    assert(exchange(a, response) == lg22::ModemStatus::OK);
    assert(response.complete && response.status == 200 && response.body == "{}");
    assert(a.sslClient_.writes == 3 && a.tcpClient_.disarmed && testNow == 1600);
    std::cout << "PASS delayed_acceptance_success\n";
  }
  {
    Adapter a;
    lg8::HttpResponse response;
    assert(exchange(a, response) == lg22::ModemStatus::HTTP_READ_TIMEOUT);
    assert(response.bytes.empty() && !response.complete && testNow == 20000);
    assert(std::strcmp(a.lastStageDetail_, "HTTP_READ_TIMEOUT_0B") == 0);
    assert(a.sslClient_.writes == 3 && a.tcpClient_.disarmed);
    std::cout << "PASS zero_response_deadline\n";
  }
  {
    Adapter a;
    a.sslClient_.acceptanceDelay = 6500;
    a.sslClient_.responseAt = 20500;
    a.sslClient_.response = completeResponse();
    lg8::HttpResponse response;
    assert(exchange(a, response) == lg22::ModemStatus::HTTP_READ_TIMEOUT);
    assert(response.bytes.empty() && testNow == 20000);
    std::cout << "PASS delayed_acceptance_consumes_shared_budget\n";
  }
  {
    Adapter a;
    a.sslClient_.response = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 9\r\n\r\n{";
    lg8::HttpResponse response;
    assert(exchange(a, response) == lg22::ModemStatus::HTTP_READ_TIMEOUT);
    assert(!response.complete && !response.invalid && response.bytes.size() > 0 && testNow == 20000);
    std::cout << "PASS incomplete_response\n";
  }
  {
    Adapter a;
    a.sslClient_.closeAt = 100;
    lg8::HttpResponse response;
    assert(exchange(a, response) == lg22::ModemStatus::HTTP_READ_TIMEOUT);
    assert(response.bytes.empty() && testNow == 100);
    assert(std::strcmp(a.lastStageDetail_, "HTTP_READ_TIMEOUT_0B") == 0);
    std::cout << "PASS closure_before_response\n";
  }
  {
    Adapter a;
    a.sslClient_.response = "HTTP/1.1 200 OK\r\n";
    a.sslClient_.closeAt = 100;
    lg8::HttpResponse response;
    assert(exchange(a, response) == lg22::ModemStatus::HTTP_READ_TIMEOUT);
    assert(!response.complete && response.bytes.size() > 0 && testNow == 100);
    std::cout << "PASS closure_during_response\n";
  }
  {
    Adapter a;
    a.sslClient_.failedWrite = true;
    lg8::HttpResponse response;
    assert(exchange(a, response) == lg22::ModemStatus::HTTP_WRITE_FAILED);
    assert(response.bytes.empty() && a.sslClient_.writes == 1 && a.tcpClient_.disarmed);
    std::cout << "PASS rejected_acceptance\n";
  }
  {
    Adapter a;
    a.sslClient_.shortWrite = true;
    a.sslClient_.response = completeResponse();
    lg8::HttpResponse response;
    // A zero-byte short write at the final byte must fail, never qualify partial TX.
    assert(exchange(a, response) == lg22::ModemStatus::HTTP_WRITE_FAILED);
    assert(!response.complete && a.tcpClient_.disarmed);
    std::cout << "PASS partial_write_rejection\n";
  }
  return 0;
}
