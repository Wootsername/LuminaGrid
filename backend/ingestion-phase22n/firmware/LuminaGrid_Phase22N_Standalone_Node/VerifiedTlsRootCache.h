#pragma once

#include <memory>
#include <new>
#include "ClientCore.h"

namespace lg22 {

// Keep the SSL client bound to a live list across a validated root rotation.
template <class AnchorList, unsigned CaFlag>
class VerifiedTlsRootCache {
  std::unique_ptr<AnchorList> anchors_;
  char sha256_[65]{};
  uint8_t pemDigest_[32]{};

public:
  const AnchorList *get() const { return anchors_.get(); }

  template <class Bind>
  bool load(const lg8::Endpoint &endpoint, lg8::Crypto &crypto, Bind bind) {
    if (!endpoint.valid()) return false;
    const auto *pem = reinterpret_cast<const uint8_t *>(endpoint.rootPem);
    uint8_t configuredPemDigest[32]{};
    if (!crypto.hash(pem, strlen(endpoint.rootPem), configuredPemDigest)) return false;
    if (anchors_ && strcmp(sha256_, endpoint.rootSha256) == 0 &&
        memcmp(pemDigest_, configuredPemDigest, sizeof(pemDigest_)) == 0) return true;

    std::unique_ptr<AnchorList> next(new (std::nothrow) AnchorList());
    if (!next || !next->append(endpoint.rootPem) || next->getCount() != 1) return false;
    const auto *certs = next->getX509Certs();
    const auto *anchors = next->getTrustAnchors();
    if (!certs || !certs[0].data || !anchors || !(anchors[0].flags & CaFlag)) return false;

    uint8_t digest[32]{};
    char fingerprint[65]{};
    if (!crypto.hash(certs[0].data, certs[0].data_len, digest)) return false;
    lg8::hex(digest, 32, fingerprint);
    if (strcmp(fingerprint, endpoint.rootSha256) != 0) return false;

    bind(next.get());
    anchors_.swap(next);
    memcpy(sha256_, fingerprint, sizeof(sha256_));
    memcpy(pemDigest_, configuredPemDigest, sizeof(pemDigest_));
    return true;
  }
};

} // namespace lg22
