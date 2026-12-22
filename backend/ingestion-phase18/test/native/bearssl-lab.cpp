#include <winsock2.h>
#include <ws2tcpip.h>
#include <fstream>
#include <iostream>
#include <iterator>
#include <vector>
#include <array>
#include <ctime>
#include "bearssl.h"
#include "LabCore.h"

class BearCrypto : public lg8::Crypto {
public:
  bool hash(const uint8_t *bytes, size_t length, uint8_t out[32]) override {
    br_sha256_context context;
    br_sha256_init(&context);
    br_sha256_update(&context, bytes, length);
    br_sha256_out(&context, out);
    return true;
  }
  bool hmac(const uint8_t key[32], const uint8_t *bytes, size_t length, uint8_t out[32]) override {
    br_hmac_key_context keyContext;
    br_hmac_context context;
    br_hmac_key_init(&keyContext, &br_sha256_vtable, key, 32);
    br_hmac_init(&context, &keyContext, 32);
    br_hmac_update(&context, bytes, length);
    br_hmac_out(&context, out);
    lab18::wipe(&keyContext, sizeof(keyContext));
    lab18::wipe(&context, sizeof(context));
    return true;
  }
};

struct Socket {
  SOCKET handle = INVALID_SOCKET;
  bool open(unsigned port) {
    handle = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
    if (handle == INVALID_SOCKET) return false;
    DWORD timeout = 2000;
    setsockopt(handle, SOL_SOCKET, SO_RCVTIMEO, reinterpret_cast<const char *>(&timeout), sizeof(timeout));
    setsockopt(handle, SOL_SOCKET, SO_SNDTIMEO, reinterpret_cast<const char *>(&timeout), sizeof(timeout));
    sockaddr_in address{};
    address.sin_family = AF_INET;
    address.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    address.sin_port = htons(u_short(port));
    return connect(handle, reinterpret_cast<sockaddr *>(&address), sizeof(address)) == 0;
  }
  ~Socket() { if (handle != INVALID_SOCKET) closesocket(handle); }
};

static int lowRead(void *context, unsigned char *buffer, size_t length) {
  const int count = recv(static_cast<Socket *>(context)->handle, reinterpret_cast<char *>(buffer), int(length), 0);
  return count > 0 ? count : -1; // Winsock EOF is failure to BearSSL, not a retry.
}
static int lowWrite(void *context, const unsigned char *buffer, size_t length) {
  const int count = send(static_cast<Socket *>(context)->handle, reinterpret_cast<const char *>(buffer), int(length), 0);
  return count > 0 ? count : -1;
}
static void saveDn(void *context, const void *raw, size_t length) {
  auto *value = static_cast<std::vector<unsigned char> *>(context);
  auto *bytes = static_cast<const unsigned char *>(raw);
  value->insert(value->end(), bytes, bytes + length);
}
static int hexDigit(char c) { return c <= '9' ? c - '0' : c - 'a' + 10; }


static bool selfTest() {
  const uint8_t scope[32]{};
  uint8_t packet[lab18::frameSize]{};
  memcpy(packet, "LG18", 4);
  packet[19] = 1;
  memset(packet + 20, 0x72, 32);
  auto accepts = [&](size_t length, bool extra) {
    lab18::ProvisionFrame reader;
    lab18::Grant grant;
    for (size_t i = 0; i < length; ++i) if (!reader.feed(packet[i])) return false;
    if (extra) reader.feed(0);
    const bool valid = reader.take(scope, grant);
    if (reader.take(scope, grant)) return false;
    return valid;
  };
  if (!accepts(sizeof(packet), false) || accepts(sizeof(packet) - 1, false) ||
      accepts(sizeof(packet), true)) return false;
  packet[52] = 1;
  if (accepts(sizeof(packet), false)) return false;
  packet[52] = 0;
  memset(packet + 20, 0x33, 32);
  if (accepts(sizeof(packet), false)) return false;
  packet[19] = 0;
  memset(packet + 20, 0x72, 32);
  if (accepts(sizeof(packet), false)) return false;
  lg8::HttpResponse generic;
  const std::string body = "{\"code\":\"contract_rejected\"}";
  const std::string wire = "HTTP/1.1 404 Test\r\nContent-Type: application/json\r\nContent-Length: " +
    std::to_string(body.size()) + "\r\n\r\n" + body;
  for (const char byte : wire) generic.feed(byte);
  return lab18::classify(generic, "00000000000000000000000000000001") == lab18::Outcome::Rejected;
}
int main(int argc, char **argv) {
  // All network destinations in this executable are loopback. Credentials are
  // disposable fixtures passed over stdin, never logged or accepted via argv.
  if (argc == 2 && !strcmp(argv[1], "--self-test")) {
    const bool passed = selfTest();
    std::cout << (passed ? "{\"passed\":true}" : "{\"passed\":false}") << "\n";
    return passed ? 0 : 1;
  }
  if (argc != 5) return 2;
  const unsigned port = std::stoul(argv[1]);
  const std::string hostname = argv[2], mode = argv[4];
  if (port < 1 || port > 65535 || hostname.size() < 6 ||
      hostname.compare(hostname.size() - 5, 5, ".test")) return 2;
  std::array<std::string, 6> fields;
  for (auto &field : fields) if (!std::getline(std::cin, field)) return 2;
  const auto &device = fields[0], &keyId = fields[1], &version = fields[2],
    &utc = fields[3], &nonceHex = fields[4];
  if (!lg7::hex(fields[5].c_str(), lab18::frameSize * 2) ||
      !lg7::hex(nonceHex.c_str(), 32) || !lg7::utc(utc.c_str())) return 2;


  std::ifstream certificate(argv[3], std::ios::binary);
  std::vector<unsigned char> der{std::istreambuf_iterator<char>(certificate), {}}, dn;
  br_x509_decoder_context decoded;
  br_x509_decoder_init(&decoded, saveDn, &dn);
  br_x509_decoder_push(&decoded, der.data(), der.size());
  const auto *publicKey = br_x509_decoder_get_pkey(&decoded);
  if (!publicKey || !br_x509_decoder_isCA(&decoded) || dn.empty()) return 2;
  br_x509_trust_anchor anchor{};
  anchor.dn = {dn.data(), dn.size()};
  anchor.flags = BR_X509_TA_CA;
  anchor.pkey = *publicKey;

  br_ssl_client_context client;
  br_x509_minimal_context verifier;
  br_ssl_client_init_full(&client, &verifier, &anchor, 1);
  br_ssl_engine_set_versions(&client.eng, BR_TLS12, BR_TLS12);
  const time_t now = std::time(nullptr);
  br_x509_minimal_set_time(&verifier, uint32_t(now / 86400 + 719528), uint32_t(now % 86400));
  unsigned char buffer[BR_SSL_BUFSIZE_BIDI];
  br_ssl_engine_set_buffer(&client.eng, buffer, sizeof(buffer), 1);
  if (!br_ssl_client_reset(&client, hostname.c_str(), 0)) return 2;

  BearCrypto crypto;
  uint8_t hash[32], scope[32], nonce[16];
  char fingerprint[65];
  crypto.hash(der.data(), der.size(), hash);
  lg8::hex(hash, sizeof(hash), fingerprint);
  lg8::Endpoint profile{hostname.c_str(), hostname.c_str(), lg7::audience,
    "-----BEGIN CERTIFICATE-----", fingerprint, true};
  lab18::Identity identity{device.c_str(), keyId.c_str(), version.c_str()};
  if (lab18::approved(profile, identity) || !lab18::fingerprint(profile, identity, crypto, scope)) return 2;
  lab18::ProvisionFrame frame;
  for (size_t i = 0; i < lab18::frameSize; ++i)
    if (!frame.feed(hexDigit(fields[5][2*i]) * 16 + hexDigit(fields[5][2*i+1]))) return 2;
  lab18::wipe(fields[5].data(), fields[5].size());
  lab18::Grant grant;
  if (!frame.take(scope, grant)) return 2;
  for (size_t i = 0; i < sizeof(nonce); ++i)
    nonce[i] = uint8_t(hexDigit(nonceHex[2*i]) * 16 + hexDigit(nonceHex[2*i+1]));
  if (mode == "wrong-key") grant.key[0] ^= 0x80;
  char request[lg8::REQUEST_MAX + 1]{};
  if (!lab18::request(profile, identity, grant, utc.c_str(), uint32_t(now), nonce, crypto, request, sizeof(request)))
    return 2;
  lab18::wipe(grant.key, sizeof(grant.key));
  std::string wire(request);
  lab18::wipe(request, sizeof(request));
  if (mode == "forwarded-header") wire.insert(wire.find("\r\n") + 2, "X-Forwarded-For: 127.0.0.1\r\n");
  if (mode == "wrong-host") {
    const auto start = wire.find("Host: ") + 6;
    wire.replace(start, hostname.size(), "wrong.test");
  }

  WSADATA winsock;
  if (WSAStartup(MAKEWORD(2, 2), &winsock) != 0) return 2;
  Socket socket;
  if (!socket.open(port)) return 2;
  br_sslio_context io;
  br_sslio_init(&io, &client.eng, lowRead, &socket, lowWrite, &socket);
  const bool sent = br_sslio_write_all(&io, wire.data(), wire.size()) == 0 && br_sslio_flush(&io) == 0;
  lab18::wipe(wire.data(), wire.size());
  lg8::HttpResponse response;
  if (sent) {
    while (!response.complete && !response.invalid) {
      unsigned char byte;
      if (br_sslio_read(&io, &byte, 1) != 1) break;
      response.feed(char(byte));
    }
  }
  std::cout << "{\"sent\":" << (sent ? "true" : "false") << ",\"tlsError\":"
    << br_ssl_engine_last_error(&client.eng) << ",\"status\":" << response.status
    << ",\"outcome\":" << int(lab18::classify(response, grant.requestId))
    << ",\"complete\":" << (response.complete ? "true" : "false")
    << "}\n";
}
