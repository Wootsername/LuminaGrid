# Phase 10 architecture and security boundary

Date: 2026-11-18 Asia/Manila. All staging values remain unapproved/disabled. Source paths below are relative to the repository.

## Composition and authority

backend/ingestion-phase10/src/bootstrap.cjs::startReceiptOnly validates a copied, deeply frozen configuration before listening. It imports only the unchanged backend/ingestion-phase7/src/protocol.cjs and https-service.cjs from earlier runtime code. The request listener is the original createIngestionServer handler, given a private frozen submit-only facade. The public service object exposes only address(), frozen policy information, and stop().

The receipt evaluator has no admission/recovery/writer/storage adapter. There is no Firebase call, Admin credential loader, worker timer, provisioning API or outbox dispatcher. Mutating policy/mode/config cannot produce an absent capability. These are application and read-only database restrictions, not a JavaScript sandbox for malicious trusted provider code or a compromised OS. The future Linux OS profile separately restricts filesystem and egress authority.

src/read-only-ledger.cjs::openReadOnlyLedger opens only an existing regular non-symlink file with DatabaseSync(readOnly:true,allowExtension:false), sets query_only=ON and trusted_schema=OFF, verifies exact current Phase7 table/column/key shape and quick_check, then installs readAuthorizer. The authorizer permits only SELECT and main.devices/main.requests reads, denying writes, PRAGMA changes, ATTACH, function invocation, nonce access and indirect view/trigger access. Only lookupDevice, lookupReceipt and close escape the closure. No old Ledger constructor runs in the receipt child; that constructor would create schema.

The schema is devices/requests/nonces; requests hold existing operation/outbox state. There is no heartbeat table or remote adapter in this composition. Future incompatible schemas are rejected, never migrated. readOnly/query_only protect logical database content; WAL shared-memory bookkeeping is separate filesystem state. Local tests compare all three tables and main database SHA-256; this is not a claim that every WAL/SHM byte can never change.

## Authentication and responses

src/receipt.cjs::createReceiptEvaluator calls the original Phase7 metadata, sha, validMac, parseBody and utc functions. The audience stays luminagrid-phase7-staging-v1; route stays POST /v1/device/telemetry. No alternate canonicalization or HMAC implementation was introduced. Maximum body512bytes, headers8192bytes, response bodies bounded by the original contract.

The evaluator checks existing active device, key ID/version, configured protected reference, provider lease identity/version/revocation, HMAC, a second current registry lookup, schema, numeric streetlight binding, and fresh signed UTC (-120s/+15s). Receipt lookup follows those checks. Receipt queries may refer to historical stored samples; they do not admit fresh samples or reserve nonces.

| Existing state | Response |
|---|---|
| No receipt |404 receipt_not_found|
| COMPLETE |200 committed, replay=true|
| PENDING / INFLIGHT |202 pending_not_committed|
| Same operation with changed sid/body digest |409 idempotency_conflict|
| CONFLICT |409 storage_conflict|
| REVOKED receipt |403 revoked|
| Missing/bad/revoked auth |401 authentication_failed|
| Cross-streetlight signed sample |403 cross_node_denied|
| Incoherent stored body/state or internal failure |503 commit_not_confirmed|

No state changes follow any response. An existing COMPLETE fixture is pre-seeded trusted local state, not evidence that the new receipt runtime delivered data. Existing Phase7/8 emulator suites separately exercise their unchanged commit/recovery path.

src/logging.cjs::decisionLog emits only event, allowlisted decision and numeric/null status. authenticated_receipt_not_found confirms completed HMAC/schema/binding validation before the miss; wrong_route distinguishes an unrelated404. Invalid signature, revoked/missing/wrong key, wrong streetlight and internal failure have separate safe decisions. Logs contain no request IDs, nonces, signatures, device/key references, bodies, addresses or exception text. Logger errors do not print fallback secrets. Decision records describe evaluation, not proof that the client received the response. Correlate an isolated one-request window using safe process lifecycle and operator time; do not add identifying fields.

## Protected key-provider interface

startReceiptOnly accepts a frozen object with exactly kind and readKey as own properties; getters and additional methods are rejected.

~~~
kind: "protected-reference"   // staging-review only
readKey({deviceId,keyId,version,reference}, {signal})
  -> {state:"active",key:Buffer32,deviceId,keyId,version,reference}
  -> {state:"missing"} or {state:"revoked"}
~~~

Each returned active lease must echo the supplied reference fields exactly. Timeout/errors fail closed; AbortSignal is delivered on the provider deadline. The evaluator zeroes its own key copy. A real provider remains responsible for its protected key/cache lifetime, cancellation and revocation source. It must not use an indefinitely cached active key, load Firebase credentials or expose enrollment. The provider is trusted injected code, not arbitrary request-selected code. Implementing its operational driver and issuing a real key require later authorization.

The new fixtures/synthetic-provider.cjs exposes only public offline Node1/Node3 patterns; test controls stay outside the runtime. staging-review rejects offline-synthetic providers, synthetic/offline references, and known public zero/fixture key patterns even if a caller mislabels the provider. There is no general way to detect every arbitrary publicly leaked key: provisioning custody and review remain required.

## Endpoint, lifetime and concurrency

src/config.cjs::validateConfig requires explicit enabled=true, localhost bind, approved exact hostname/allowlist, fixed audience, paths, references and bounded limits. staging-review additionally requires endpoint/deployment/runtime/quiescence review flags, a non-reserved hostname, no OneDrive/UNC ledger and the patched SQLite gate. Production project/database aliases, all Firebase database hosts and numeric TLS names are rejected. Flags record supplied review assertions; they do not establish cloud ownership.

src/tls-profile.cjs::loadTlsProfile checks configured root fingerprint, CA/leaf roles, validity, chain signatures, SAN hostname and key pairing before startup. Tests use disposable local CA/leafs only. The actual HTTPS listener permits TLS1.2/1.3, requires exact SNI, certificate hostname and HTTP Host, and rejects forwarded headers through the original strict HTTP handler. TLS session resumption is disabled to retain explicit SNI on each full handshake. No trust-all mode, numeric identity, redirect or permanent IP exists.

Connections and active application jobs have explicit caps; handshake, request, provider and processing deadlines are bounded. Provider code must honor its cancellation contract; synchronous hostile code is outside this boundary. stop() rejects new work, closes/drains sockets with a deadline, waits for bounded evaluation, closes SQLite and releases only its own lock.

src/instance-lock.cjs::expectedInstanceLockPath derives a fixed lock basename from the existing file device/inode; prepareInstanceLockPath rejects alternate filenames. The staging directory is /run/luminagrid-receipt. Atomic exclusive creation protects a single host/inode; an existing stale lock is never automatically broken. Root-owned registry directories and quiescent replacement are required to prevent inode replacement or a second private mount from bypassing this host-level rule. It is not distributed coordination.

## Evidence

test/phase10.test.cjs verifies these behaviors over actual localhost TLS and SQLite. test/child.cjs starts a fresh restricted process, checks the module graph excludes old writer/Firebase modules, traps outbound APIs and observes zero attempted outbound calls through the instrumented paths. This is useful process evidence, not kernel packet capture or an OS sandbox verification. Tests alone do not prove physical sensor identity, cellular HMAC, Linux sandbox, real CA issuance or cloud isolation.
