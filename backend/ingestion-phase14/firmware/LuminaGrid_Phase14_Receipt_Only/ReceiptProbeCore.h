#pragma once
#include "ClientCore.h"
#include "PersistentOperation.h"

namespace lg14 {
inline void wipe(void *data, size_t length) {
  volatile uint8_t *bytes = static_cast<volatile uint8_t *>(data);
  while (length--) *bytes++ = 0;
}

struct Identity {
  const char *deviceId;
  const char *keyId;
  const char *version;
  bool valid() const {
    return lg7::identifier(deviceId) && lg7::identifier(keyId) && lg7::version(version);
  }
};

inline bool approvedTailscaleProfile(const lg8::Endpoint &endpoint, const Identity &identity) {
  if (!endpoint.valid() || !identity.valid()) return false;
  const size_t n = strlen(endpoint.host);
  return n > 7 && strcmp(endpoint.host + n - 7, ".ts.net") == 0 &&
    strchr(endpoint.host, '.') < endpoint.host + n - 7 &&
    strncmp(identity.deviceId, "synthetic", 9) != 0 &&
    strncmp(identity.keyId, "synthetic", 9) != 0;
}

inline bool validKey(const uint8_t key[32]) {
  for (uint8_t fixture : {0x00, 0x11, 0x33, 0x44}) {
    uint8_t different = 0;
    for (size_t i = 0; i < 32; ++i) different |= key[i] ^ fixture;
    if (different == 0) return false;
  }
  return true;
}

inline bool hostScope(const lg8::Endpoint &endpoint, lg8::Crypto &crypto, char out[65]) {
  char scope[384];
  const int length = snprintf(scope, sizeof(scope), "phase14-receipt\n%s\n%s\n%s\n1\n",
    endpoint.host, endpoint.rootSha256, endpoint.audience);
  uint8_t hash[32];
  if (length <= 0 || size_t(length) >= sizeof(scope) ||
      !crypto.hash(reinterpret_cast<const uint8_t *>(scope), size_t(length), hash)) return false;
  lg8::hex(hash, sizeof(hash), out);
  wipe(hash, sizeof(hash));
  return true;
}

inline bool matchesScope(const lg8::Operation &operation, const Identity &identity, const char *scope) {
  return identity.valid() && !strcmp(operation.deviceId, identity.deviceId) &&
    !strcmp(operation.keyId, identity.keyId) && !strcmp(operation.keyVersion, identity.version) &&
    !strcmp(operation.endpointHash, scope);
}

// A canonical diagnostic body is required by the Phase 7 wire format.
// It is never populated from physical samples.
inline bool prepare(lg8::Journal &journal, lg8::Operation &operation, const Identity &identity,
    const char *scope, const char *utc, uint32_t epoch, const char *requestId) {
  if (!identity.valid() || !lg7::hex(scope, 64) || !lg7::hex(requestId, 32)) return false;
  operation = lg8::Operation();
  strcpy(operation.requestId, requestId);
  strcpy(operation.deviceId, identity.deviceId);
  strcpy(operation.keyId, identity.keyId);
  strcpy(operation.keyVersion, identity.version);
  strcpy(operation.endpointHash, scope);
  char readingId[64];
  const int count = snprintf(readingId, sizeof(readingId), "r_%lu_%s", (unsigned long)epoch, requestId);
  if (count <= 0 || size_t(count) >= sizeof(readingId)) return false;
  const lg7::Sample fixture{1800, 1200, 2160, 1, utc, readingId, 1};
  if (!lg7::payload(fixture, operation.body, sizeof(operation.body))) return false;
  operation.bodyLength = uint16_t(strlen(operation.body));
  return journal.prepare(operation);
}

enum class Outcome { MissingReceiptCandidate, Rejected, Ambiguous, UnexpectedCommit };

inline Outcome classify(const lg8::HttpResponse &response, const char *requestId) {
  if (!response.complete || response.invalid) return Outcome::Ambiguous;
  lg8::Receipt parsed;
  if (!lg8::receiptJson(response.body, parsed)) return Outcome::Ambiguous;
  if (response.status == 200 && parsed.code == "committed") return Outcome::UnexpectedCommit;
  // Phase 10 emits exactly code and request_id for a miss. Reject replay
  // and alternate framing even if the shared parser allowed those fields.
  const std::string exact = std::string("{\"code\":\"receipt_not_found\",\"request_id\":\"") + requestId + "\"}";
  if (response.status == 404 && parsed.id == requestId && response.body == exact)
    return Outcome::MissingReceiptCandidate;
  return Outcome::Rejected;
}
}
