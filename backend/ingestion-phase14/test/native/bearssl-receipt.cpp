#include <winsock2.h>
#include <ws2tcpip.h>
#include <fstream>
#include <iostream>
#include <iterator>
#include <vector>
#include <array>
#include <ctime>
#include "bearssl.h"
#include "ReceiptProbeCore.h"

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
    lg14::wipe(&keyContext, sizeof(keyContext));
    lg14::wipe(&context, sizeof(context));
    return true;
  }
};

class MemoryStore : public lg8::BlobStore {
  lg8::Operation data[2];
  bool present[2]{};
public:
  bool exists(unsigned slot) override { return present[slot]; }
  bool read(unsigned slot, lg8::Operation &operation) override {
    if (!present[slot]) return false;
    operation = data[slot];
    return true;
  }
  bool write(unsigned slot, const lg8::Operation &operation) override {
    data[slot] = operation;
    present[slot] = true;
    return true;
  }
};

struct Socket {
  SOCKET handle = INVALID_SOCKET;
  bool open(unsigned port) {
    handle = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
    if (handle == INVALID_SOCKET) return false;
    DWORD timeout = 4000;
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
  return recv(static_cast<Socket *>(context)->handle, reinterpret_cast<char *>(buffer), int(length), 0);
}
static int lowWrite(void *context, const unsigned char *buffer, size_t length) {
  return send(static_cast<Socket *>(context)->handle, reinterpret_cast<const char *>(buffer), int(length), 0);
}
static void saveDn(void *context, const void *raw, size_t length) {
  auto *value = static_cast<std::vector<unsigned char> *>(context);
  auto *bytes = static_cast<const unsigned char *>(raw);
  value->insert(value->end(), bytes, bytes + length);
}
static int hexDigit(char c) { return c <= '9' ? c - '0' : c - 'a' + 10; }

int main(int argc, char **argv) {
  // All network destinations in this executable are loopback. Credentials are
  // disposable fixtures passed over stdin, never logged or accepted via argv.
  if (argc != 5) return 2;
  const unsigned port = std::stoul(argv[1]);
  const std::string hostname = argv[2], mode = argv[4];
  if (port < 1 || port > 65535) return 2;
  std::array<std::string, 7> fields;
  for (auto &field : fields) if (!std::getline(std::cin, field)) return 2;
  const auto &device = fields[0], &keyId = fields[1], &version = fields[2], &utc = fields[4],
             &requestId = fields[5], &nonce = fields[6];
  if (!lg7::hex(fields[3].c_str(), 64)) return 2;
  uint8_t key[32];
  for (size_t i = 0; i < 32; ++i) key[i] = uint8_t(hexDigit(fields[3][2*i]) * 16 + hexDigit(fields[3][2*i+1]));
  lg14::wipe(fields[3].data(), fields[3].size());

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
  uint8_t hash[32];
  char fingerprint[65], scope[65];
  crypto.hash(der.data(), der.size(), hash);
  lg8::hex(hash, sizeof(hash), fingerprint);
  // The DER anchor above is authoritative. The nonempty marker below is only
  // used to exercise the existing formatter's profile structure in this lab.
  lg8::Endpoint profile{hostname.c_str(), hostname.c_str(), lg7::audience,
    "-----BEGIN CERTIFICATE-----", fingerprint, true};
  lg14::Identity identity{device.c_str(), keyId.c_str(), version.c_str()};
  if (lg14::approvedTailscaleProfile(profile, identity)) return 2; // .test cannot arm production.
  if (!lg14::hostScope(profile, crypto, scope) || !lg14::validKey(key)) return 2;
  MemoryStore store;
  lg8::Operation op{}, resumed{};
  {
    lg8::Journal journal(store);
    if (!lg14::prepare(journal, op, identity, scope, utc.c_str(), 1794960000, requestId.c_str())) return 2;
  }
  lg8::Journal restart(store);
  if (restart.load(resumed) != lg8::Loaded::PENDING ||
      !lg14::matchesScope(resumed, identity, scope) || strcmp(op.body, resumed.body) ||
      strcmp(op.requestId, resumed.requestId)) return 2;
  if (mode == "wrong-key") key[0] ^= 0x80;

  char request[lg8::REQUEST_MAX + 1];
  const lg7::Meta metadata{device.c_str(), keyId.c_str(), version.c_str(), utc.c_str(), nonce.c_str(), resumed.requestId};
  const bool signedRequest = lg8::signedRequest(profile, metadata, key, resumed.body, crypto, request, sizeof(request));
  lg14::wipe(key, sizeof(key));
  if (!signedRequest) return 2;
  std::string wire(request);
  lg14::wipe(request, sizeof(request));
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
  lg14::wipe(wire.data(), wire.size());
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
    << ",\"outcome\":" << int(lg14::classify(response, resumed.requestId))
    << ",\"journalPending\":" << (restart.load(op) == lg8::Loaded::PENDING ? "true" : "false")
    << "}\n";
}
