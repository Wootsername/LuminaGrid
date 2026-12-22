// One receipt query using the Phase 8 transport and unchanged Phase 7 wire format.
#define TINY_GSM_MODEM_SIM800
#define TINY_GSM_RX_BUFFER 512
#define STATIC_SSLCLIENT_CONTEXT
#define STATIC_IN_BUFFER_SIZE 16709
#define STATIC_OUT_BUFFER_SIZE 16469
#include <Arduino.h>
#include <HardwareSerial.h>
#include <TinyGsmClient.h>
#include <ESP_SSLClient.h>
#include <mbedtls/md.h>
#include <bootloader_random.h>
#include <esp_random.h>
#include <time.h>
#include "PilotProfile.h"
#include "EncryptedReceiptStore.h"
#include "TransportCore.h"

static_assert(isolation::supportedTransportVersion(TINYGSM_VERSION), "Pin TinyGSM 0.12.0");
#if ESP_SSLCLIENT_VERSION_MAJOR != 3 || ESP_SSLCLIENT_VERSION_MINOR != 1 || ESP_SSLCLIENT_VERSION_PATCH != 3
#error "Pin reviewed project-local ESP_SSLClient 3.1.3"
#endif
#if defined(SSLCLIENT_INSECURE_ONLY) || defined(TINY_GSM_SSL_CLIENT_AUTHENTICATION) || defined(TINY_GSM_DEBUG)
#error "CA validation and silent plain TCP transport required"
#endif

static lg8::Endpoint disabledProfile = pilot::endpoint();
static lg14::Identity disabledIdentity = pilot::identity();
// Opaque reads retain the complete code path in the default compile artifact.
// No Serial input can modify either pointer or the compiled profile.
static const lg8::Endpoint * volatile selectedProfile = &disabledProfile;
static const lg14::Identity * volatile selectedIdentity = &disabledIdentity;
lg8::Endpoint endpoint;
lg14::Identity identity{};
EncryptedReceiptStore protectedStore;
lg8::Journal journal(protectedStore);
lg8::Operation operation;
char scopeHash[65]{};

bool initializeTrust();
#include "BoardTransport.h"

class MbedCrypto : public lg8::Crypto {
  const mbedtls_md_info_t *sha256() { return mbedtls_md_info_from_type(MBEDTLS_MD_SHA256); }
public:
  bool hash(const uint8_t *data, size_t size, uint8_t out[32]) override {
    const auto *md = sha256();
    return md && mbedtls_md(md, data, size, out) == 0;
  }
  bool hmac(const uint8_t key[32], const uint8_t *data, size_t size, uint8_t out[32]) override {
    const auto *md = sha256();
    return md && mbedtls_md_hmac(md, key, 32, data, size, out) == 0;
  }
} crypto;

bool initializeTrust() {
  static bool attempted = false, ready = false;
  if (attempted) return ready && ESP.getFreeHeap() >= 100000;
  attempted = true;
  if (!endpoint.valid() || ESP.getFreeHeap() < 100000 || !anchors.append(endpoint.rootPem) ||
      anchors.getCount() != 1) return false;
  const auto *certificates = anchors.getX509Certs();
  const auto *trusted = anchors.getTrustAnchors();
  if (!certificates || !certificates[0].data || !trusted || !(trusted[0].flags & BR_X509_TA_CA))
    return false;
  uint8_t hash[32]{};
  char encoded[65]{};
  if (!crypto.hash(certificates[0].data, certificates[0].data_len, hash)) return false;
  lg8::hex(hash, 32, encoded);
  ready = strcmp(encoded, endpoint.rootSha256) == 0;
  return ready;
}

bool formatUtc(uint32_t epoch, char out[25]) {
  time_t time = epoch;
  tm utc;
  return gmtime_r(&time, &utc) && strftime(out, 25, "%Y-%m-%dT%H:%M:%S.000Z", &utc) == 24;
}

class ReceiptApplication : public isolation::Application {
  bool attempted = false;

  bool receiptRequest(isolation::SecurePath &secure, isolation::Runtime &clock, uint32_t epoch) {
    lg8::Loaded state = journal.load(operation);
    if (state == lg8::Loaded::CORRUPT || state == lg8::Loaded::COMMITTED ||
        (state == lg8::Loaded::PENDING && !pilot::allowPendingReceiptQuery())) return false;

    char utc[25], encoded[33];
    uint8_t random[16]{};
    if (!formatUtc(epoch, utc) || !clock.nonce(random, sizeof(random))) return false;
    lg8::hex(random, sizeof(random), encoded);
    if (state == lg8::Loaded::EMPTY) {
      if (!lg14::prepare(journal, operation, identity, scopeHash, utc, epoch, encoded) ||
          !clock.nonce(random, sizeof(random))) return false;
      lg8::hex(random, sizeof(random), encoded);
    }
    if (!lg14::matchesScope(operation, identity, scopeHash)) return false;
    uint8_t key[32]{};
    if (!protectedStore.readKey(identity, scopeHash, key)) return false;
    char wireRequest[lg8::REQUEST_MAX + 1]{};
    const lg7::Meta metadata{identity.deviceId, identity.keyId, identity.version, utc, encoded, operation.requestId};
    const bool signedRequest = lg8::signedRequest(endpoint, metadata, key, operation.body,
      crypto, wireRequest, sizeof(wireRequest));
    lg14::wipe(key, sizeof(key));
    lg14::wipe(random, sizeof(random));
    const uint32_t began = clock.now();
    size_t sent = 0;
    const size_t length = strlen(wireRequest);
    if (signedRequest) {
      while (sent < length && uint32_t(clock.now() - began) < 15000) {
        const auto count = secure.write(reinterpret_cast<const uint8_t *>(wireRequest) + sent, length - sent);
        if (!count || count > length - sent) break;
        sent += count;
      }
    }
    lg14::wipe(wireRequest, sizeof(wireRequest));
    if (!signedRequest || sent != length) return false;
    secure.flush();

    lg8::HttpResponse response;
    while (uint32_t(clock.now() - began) < 45000 && !response.complete && !response.invalid) {
      if (secure.available() > 0) {
        const int value = secure.read();
        if (value >= 0) response.feed(char(value));
        else clock.idle();
      } else if (!secure.connected()) break;
      else clock.idle();
    }
    status = response.status;
    outcome = lg14::classify(response, operation.requestId);
    // No path to Journal::markCommitted, resend, erase or telemetry.
    return true;
  }

public:
  lg14::Outcome outcome = lg14::Outcome::Ambiguous;
  int status = -1;
  bool send(isolation::SecurePath &secure, isolation::Runtime &clock, uint32_t epoch) override {
    if (attempted) return false;
    attempted = true;
    if (!protectedStore.openJournal()) return false;
    const bool result = receiptRequest(secure, clock, epoch);
    protectedStore.closeJournal();
    return result;
  }
} application;

bool askLine(String &line, uint32_t timeout) {
  line = "";
  bool overflow = false;
  const auto began = millis();
  while (uint32_t(millis() - began) < timeout) {
    while (Serial.available()) {
      const int value = Serial.read();
      if (value == '\r') continue;
      if (value == '\n') return !overflow && line.length() > 0;
      if (line.length() < 64) line += char(value);
      else overflow = true;
    }
    delay(1);
  }
  return false;
}

void setup() {
  Serial.begin(115200);
  endpoint = *selectedProfile;
  identity = *selectedIdentity;
  uint8_t testKey[32]{};
  const bool ready = lg14::approvedTailscaleProfile(endpoint, identity) && initializeTrust() &&
    lg14::hostScope(endpoint, crypto, scopeHash) && protectedStore.initialize() &&
    protectedStore.readKey(identity, scopeHash, testKey);
  lg14::wipe(testKey, sizeof(testKey));
  if (!ready) {
    Serial.println("[PREFLIGHT] BLOCKED: approved profile or protected storage unavailable. No modem activity.");
    return;
  }
  String line;
  Serial.println("[OPERATOR] After authorization and modem power cycle, enter POWER_CYCLED.");
  if (!askLine(line, 120000) || line != "POWER_CYCLED") return;
  Serial.println("[CLOCK] Enter UTC <10 decimal Unix seconds> from a trusted clock.");
  if (!askLine(line, 120000) || line.length() != 14 || !line.startsWith("UTC ") ||
      !lg7::digits(line.c_str(), 4, 10)) return;
  uint64_t epoch = 0;
  for (size_t index = 4; index < 14; ++index) epoch = epoch * 10 + (line[index] - '0');
  const auto receivedAt = millis();
  if (!isolation::validClock(epoch)) return;
  Serial.println("[IPV4] Enter IPV4 <fresh public address> for the verified hostname. Input hidden.");
  isolation::OperatorIpv4Line input;
  const auto began = millis();
  while (uint32_t(millis() - began) < 60000 && !input.done) {
    while (Serial.available() && !input.done) input.feed(Serial.read());
    delay(1);
  }
  if (!input.done || input.invalid || Serial.available()) return;
  const auto route = isolation::OperatorIpv4::parse(input.value, millis());
  if (!route.accepted) return;
  modemSerial.setRxBufferSize(2048);
  modemSerial.begin(9600, SERIAL_8N1, 16, 17);
  modemSerial.setTimeout(100);
  isolation::Diagnostic probe(runtime, wire, path, endpoint, application);
  probe.run(epoch, true, route, receivedAt);
  Serial.print("TLS CHAIN: "); Serial.println(probe.result.chain.c_str());
  Serial.print("TLS HOSTNAME: "); Serial.println(probe.result.hostname.c_str());
  if (application.status >= 0) {
    Serial.print("HTTP STATUS: "); Serial.println(application.status);
  }
  if (application.outcome == lg14::Outcome::MissingReceiptCandidate)
    Serial.println("RECEIPT MISS CANDIDATE: MATCHING SERVER AUTHENTICATION EVENT REQUIRED");
  else if (application.outcome == lg14::Outcome::UnexpectedCommit)
    Serial.println("UNEXPECTED COMMIT RESPONSE: STOP AND REVIEW");
  else
    Serial.println("RECEIPT: UNCONFIRMED; LOCAL OPERATION PRESERVED IF PREPARED");
  Serial.print("MODEM CLEANUP: "); Serial.println(probe.result.overall.c_str());
  Serial.println("DONE");
}

void loop() { delay(1000); }
