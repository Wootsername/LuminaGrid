# Phase 8 architecture, credentials and service durability

Date: 2026-11-18. Isolated implementation/offline preparation only. No hosting, credential issuance, flashing or live database operation is authorized by this document.

## Identity and preserved source

Physical test board: owner-declared Node 1. Intended logical node001, Firebase string key "1", numeric streetlight_id 1. Production LuminaGrid_Firebase_Test.ino's NODE_ID=node003, STREETLIGHT_KEY="3", STREETLIGHT_ID=3 remain unchanged after legitimate reuse while adding a Firebase node. That observation does not identify a second physical board, prove intrusion or override owner intent. Cryptographic board-to-credential provisioning is still pending.

Synthetic A/node001/sid1 and B/node003/sid3 are public offline fixtures, not issued physical credentials. Every original Phase6/7, production, dashboard/backend and verified Phase5 file is protected by the Phase8 before/after hash snapshot.

## Transport and signing composition

The new Arduino project is LuminaGrid_GPRS_Secure_Ingestion_Isolation. BoardTransport.h copies Phase5's sequential raw-AT/TinyGSM UART wrappers, single plain-TCP dial and ESP32 BearSSL TLS setup. TransportCore.h adapts its AT/session ownership, existing-carrier preflight, activation and cleanup; its former Firebase probe application is replaced with IngestionApplication::send. No previous Firebase/DNS/direct-TCP diagnostic endpoint is contacted.

CarrierPreflight.h, OperatorIpv4.h and TcpDiagnostics.h are exact reference copies. All 424 local dependency files are identical to the verified Phase5 copies: TinyGSM0.12.0 and ESP_SSLClient3.1.3, including the reviewed SSLClient.h _host[254] correction. No global library install/update occurred.

SigningCore.h and SyntheticVectors.h are byte-identical copies of Phase7. lg8::signedRequest delegates canonical request construction to lg7::canonical and uses SHA-256/HMAC-SHA-256 through core mbedTLS3.6.6. The native Windows test implementation uses BCrypt for equivalent digest operations; both match the actual Phase7 Node crypto vectors. This does not execute ESP32 mbedTLS on hardware.

The actual Phase7 audience stays luminagrid-phase7-staging-v1. It must not be replaced with a hostname: that would break the existing protocol. Instead an approved endpoint profile binds one exact TLS/HTTP hostname to that fixed audience. No host is signed as an extra field; do not reuse the same credential/audience across independently trusted endpoints. Any future environment-audience change requires a separately reviewed protocol/credential scope.

Endpoint::valid requires explicit approval, identical configured/allowlisted DNS host, <=253 bytes, valid labels, the fixed audience, a configured CA PEM and expected DER SHA-256. Numeric TLS identities and Firebase database hosts are rejected. No actual hostname/IP/root certificate is invented or shipped. The manual dial address is a freshly operator-resolved public IPv4, accepted only for a bounded laboratory run; it never becomes the SNI, certificate identity, HTTP Host or audience. BoardSecurePath::tlsConnect passes the full hostname to secure.connect after establishing plain TCP; it never calls the defective public connectSSL overload or uses modem SSL.

Trust initialization parses exactly one live CA anchor, checks its CA flag and configured DER fingerprint, and keeps it alive through TLS. A 100,000-byte free-heap guard precedes TLS; both version bounds require TLS1.2. Missing profile/credential/trust fails closed before the diagnostic starts UART or its journal. Existing production setInsecure() behavior is not copied.

## Non-writing first-test policy without another signing protocol

Phase7's ordinary POST may create a record when its operation ID is unknown. Merely resending a supposedly existing operation is not a guaranteed read-only check after ledger loss.

The new backend/ingestion-phase8/src/service.cjs adds an isolated Controller with default mode receipt-only, using the SAME method/path/headers/body/HMAC and original Engine.authenticate, parseBody and Engine.status. It never calls Engine.submit, Ledger.accept or either storage method in this mode. It reads only trusted identity and durable receipt metadata, checks fresh signing UTC, sid and body digest:
- authenticated unknown receipt ->404 receipt_not_found; no nonce/outbox/reading/heartbeat changes;
- matching COMPLETE receipt ->200 committed/replay; no dispatch or heartbeat renewal;
- pending receipt ->202 pending_not_committed; no dispatch;
- tamper/cross-node/revoked/wrong-key ->deny.

Read-only queries do not reserve a new nonce; replaying the same read cannot cause a write. This policy extension needs explicit operator review but does not introduce another cryptographic wire format or unauthenticated endpoint. The first future hardware test should use an explicitly reviewed receipt-only service, not ordinary Phase7 write mode.

createLocalService wraps the original Phase7 HTTPS listener, requires an exact HTTP Host, binds only localhost and defaults to at most four concurrent processing jobs. Excess concurrent requests receive429 before admission; shutdown refuses new jobs and drains current controller/engine work. Policy unit tests and real socket tests exercise those controls. No production/cloud bootstrap or public listener is supplied. Positive writes exist only under explicit emulator-write mode guarded by the local emulator configuration. No staging-write mode is enabled in this phase.

## Client persistence and ambiguous outcomes

PersistentOperation.h implements one bounded diagnostic operation with two NVS blob slots, format/state/generation checks, CRC32, scope metadata, exact body and a stable request ID. The record is767 bytes; two copies total1534 bytes before NVS overhead. CRC protects against accidental corruption, not a malicious flash rewrite.

Journal.prepare writes and reads back both copies before any request transmission. Interrupted/torn preparation either recovers the same pending operation or stops as corrupt; it never silently invents a replacement. Journal.load selects a valid newest state and rejects conflicting operation content. A receipt transition writes/readbacks two committed copies; if interrupted, a surviving pending state safely retries, or a valid newer committed state prevents another send.

The original reading ID, operation ID, telemetry timestamp and exact body survive retries. Each send signs fresh UTC/nonce after TLS; it does not alter measurement time. ClientCore::HttpResponse requires complete bounded explicit HTTP framing, valid flat response JSON, code committed and the exact request ID before Journal.markCommitted. 202,503, missing/partial/delayed acknowledgments and unrecognized replies preserve the pending operation. Server receipts may be retrieved after measurement freshness expiry; a genuinely new old sample is rejected by Phase7's 90-second measurement policy. Do not relabel an ambiguous request to evade it.

There is no automatic retry, automatic erase, sample replacement or continuous dequeue. Pending retries do not rewrite NVS merely to change authentication UTC/nonce. A complete diagnostic needs at most two prepare and two completion blob writes. This is a single-operation laboratory journal, not an approved continuous four-node queue. Continuous telemetry needs a separately reviewed wear/retention/backpressure design; physical NVS power-cut behavior, exhaustion, corruption and recovery tests remain NOT VERIFIED. A total flash erase/lost journal must cause operator reconciliation, not silent reset of operation history.

Espressif describes NVS flash persistence and recovery considerations; those platform properties do not replace testing this firmware's power-loss boundaries. See [NVS documentation](https://docs.espressif.com/projects/esp-idf/en/stable/esp32/api-reference/storage/nvs_flash.html). Its API is used through installed Arduino Preferences; no erase routine is included.

## Cloud prerequisites and credential proposal

validation/staging-preflight.json records actual availability flags only. No Firebase credential environment or local service-account file was available for an authorized cloud inspection. Staging project, database/region, ingress hostname, deployed Rules, cloud IAM, token issuer/refresh and runtime privilege isolation are NOT VERIFIED. Phase6 candidate Rules and the byte-identical Phase7 emulator candidate are not deployed evidence. The older Phase6 ingress candidate/policy uses UID ingress-service; Phase7's current adapter/emulator policy uses phase7-ingress. Reconcile the approved issuer/Rules against the actual Phase7 contract rather than mixing these candidates.

Expected restricted service identity remains UID phase7-ingress, service=telemetry-ingress, environment=phase7-staging, with an ordinary Firebase Authentication ID token for the approved staging project. The adapter's JWT shape/claim guard is not cryptographic verification. Firebase must validate real signatures/expiry and enforce deployed Rules. No Admin SDK, database secret or service-account OAuth bypass belongs in the listener. See [Firebase REST authentication](https://firebase.google.com/docs/database/rest/auth).

A future separate provisioning task should:
1. Inventory/physically identify Node1, assign a stable opaque device handle and record node001/"1"/1 in the trusted registry.
2. Generate a fresh random test-only32-byte HMAC key outside firmware source/logs. Never promote public synthetic fixtures to a real credential.
3. Provision it through a controlled physical channel and protected board storage; keep only key ID/version and sid in SQLite. Review secure boot/flash encryption and recovery before any irreversible hardware setting.
4. Use a separate restricted secret provider on the server; no HMAC export to a browser/dashboard, Firebase Admin JSON on the board or automatic self-enrollment.
5. Provision the Firebase service user/claims through a separate audited authority. Define a revocable broker or protected refresh mechanism yielding only short-lived ordinary ID tokens to ingestion. The listener must not hold credential-minting/Admin authority. Verify actual issuer/audience, claims, refresh failure behavior, revoked sessions and runtime IAM independently.
6. Coordinate pause/drain, key-version advancement, old-key rejection and same-sid compromise recovery using Ledger.rotate/revoke/recover. Preserve pending operation body/IDs; any scope migration needs an explicit recovery procedure, not regeneration of measurements.
7. Keep staging keys/endpoints/audience scope separate from production. Register a real second board only when physically inventoried; synthetic Node3 is not proof one exists.

The supplied sketch intentionally has only fixed synthetic identity/key material and a disabled network-provisioning gate. Merely changing a boolean is not an approved credential solution. A real provider and controlled lab profile remain explicit blockers.

Without Wi-Fi/Bluetooth, ESP32 entropy requires the internal source used by bootloader_random_enable; this diagnostic has no ADC/I2S sensor sampling while it is enabled. Production ACS712/voltage ADC integration must coordinate entropy and sensor ownership rather than copying this timing blindly. See [ESP32 RNG requirements](https://docs.espressif.com/projects/esp-idf/en/stable/esp32/api-reference/system/random.html).

## Hosting/storage decision

Retain SQLite only for a reviewed single-host deployment on a reliable persistent local filesystem/block volume with fsync support, access controls, storage monitoring, consistent backup and an incident/restart runbook. Do not use this OneDrive source checkout, an ephemeral container/instance disk, an unreviewed network filesystem or multi-host shared ledger.

Actual tests verify journal_mode=WAL, synchronous=FULL, durable receipts, duplicate behavior, abrupt server-kill recovery and controller shutdown/concurrency. A real SQLite backup test also proves that restoring an older snapshot loses newer nonce reservations. Backups are not replay-proof: freeze dispatch, reconcile against remote records, retire/rotate compromised or rolled-back key scopes and establish a reviewed recovery barrier before resuming. Never silently create a fresh hosted ledger if expected state is missing.

Node24.14 node:sqlite is experimental, so hosting/runtime approval remains pending; see [the pinned runtime documentation](https://nodejs.org/download/release/v24.14.0/docs/api/sqlite.html). SQLite FULL cannot establish provider hardware fsync guarantees or atomically commit Firebase reading, heartbeat and local receipt. No exactly-once claim is made.

If the chosen platform cannot supply a persistent single-host volume, prefer a separately designed managed transactional store such as PostgreSQL with unique nonce/operation/reading constraints, transactional outbox, ownership leases and acknowledged durable commits. That alternative is NOT implemented or tested here; test crash/replay/receipt/rollback semantics before replacing SQLite. It is not enough to copy the current in-memory model or use an ephemeral cache.

Before hosting also resolve ledger retention/capacity, key-provider isolation, service supervision, recovery alerting, TLS renewal, global TLS/socket limits, request admission quotas and independent security review. Four concurrent application jobs do not bound pre-authentication TLS-handshake/socket resource consumption. Reverse-proxy integration needs review because the original protocol rejects arbitrary forwarding headers.
