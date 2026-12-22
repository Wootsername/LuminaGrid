# Phase 7 implementation and validation report

Date: 2026-11-18, Asia/Manila. Result: isolated implementation and offline validation COMPLETE. Hosting, real credential provisioning, physical signing/TLS integration and the first staging write remain pending. No deployment or hardware upload occurred.

## Identity correction and preserved milestones

The owner confirms the current physical ESP32 + SIM800L test unit is Node 1, intended node001 / Firebase string streetlight key "1" / numeric ID 1. The existing LuminaGrid_Firebase_Test.ino still declares node003/"3"/3 (NODE_ID, STREETLIGHT_KEY and STREETLIGHT_ID). These values resulted from legitimate firmware reuse while adding a Firebase node. They remain historical source evidence, not proof of intrusion, an accidental identity change or a separately provisioned physical Node 3. Owner intent establishes intended configuration, not cryptographic attestation.

Corrected interpretation appears only in these existing Phase 6 documents:
- docs/security/phase6/DEVICE_AUTHENTICATION_REVIEW.md
- docs/security/phase6/README.md
- docs/security/phase6/validation/report-template.md

Synthetic test A is independently bound to node001/sid1; synthetic B to node003/sid3. Neither is a real issued credential. Future nodes 2 and 4 have provisioning-schema coverage; no physical four-node deployment is claimed.

The supplied Phase 5 operator milestone remains demonstrated: TCP 827 ms, ESP32-managed TLS 8435 ms, TLS error 0, verified chain/hostname, complete Firebase HTTP 401 and verified cleanup. This establishes secure endpoint reachability and denial on the tested path, not device authorization, a successful write or security of all database paths. No earlier DNS/direct-TCP/HTTP/HTTPS diagnostic was repeated.

## Implemented deliverables

All new implementation is under backend/ingestion-phase7; all new design/runbook/report documentation is under docs/security/phase7.

| Component and actual functions | Result |
|---|---|
| src/protocol.cjs: metadata, canonicalPayload, canonical, mac, validMac, parseBody, utc | Versioned HMAC-SHA-256 binds method/path/audience/device/key version/UTC/nonce/request ID/body digest; strict eight-field canonical bytes; constant-time fixed-size digest comparison. |
| src/ledger.cjs: Ledger.provision/rotate/revoke/recover, accept, claim, complete, retry, pending | Trusted immutable device/sid mapping; metadata-only registry; disk-backed SQLite WAL/FULL transactions for nonces, operation IDs, reading reservations and outbox/receipts. |
| src/engine.cjs: Engine.authenticate/submit/deliver/recoverPending/waitIdle | Bounded secret-provider lookup, authentication, routing, validation, durable admission, recoverable restricted dispatch, safe completion and orderly shutdown support. |
| src/https-service.cjs: createIngestionServer, listenLocal | Separate HTTPS factory, TLS >=1.2, strict route/headers/body, small safe replies and event/status-only logs. Not registered in current backend. |
| src/local.cjs: main | Explicit synthetic-emulator-only localhost launcher, no live token loader or cloud bootstrap, serial awaited recovery loop and shutdown drain. Implicit start is refused. |
| src/firebase-adapter.cjs: createRestrictedFirebaseAdapter, ensureReading, ensureHeartbeat | Injected ordinary-ID-token REST adapter, fixed paths, ETag conditional creates/heartbeat updates, bounded attempts, no Admin SDK, known production hosts/aliases blocked. |
| rules/staging-ingress.rules.json | Emulator-tested dedicated-staging candidate; create-only telemetry, matching existing streetlight heartbeat, protected paths denied. Not deployed and not a production Rules replacement. |
| fixtures/synthetic.cjs, signing-vectors.json | Public offline A/B credentials and byte-level interoperability vectors. No physical credential issuance. |
| firmware/LuminaGrid_Phase7_Signing_Prototype | Standalone offline SigningCore.h + SyntheticVectors.h + .ino; core mbedTLS SHA-256/HMAC, no networking or secrets in Serial output. |
| test/ and validation/ | Protocol/schema/authentication, real TLS, real local Rules/REST, process interruption, concurrent acceptance and native canonicalization evidence. |
| docs/security/phase7/ADR-007.md, PROTOCOL_AND_PROVISIONING.md, STAGING_WRITE_RUNBOOK.md | Architecture/security review, exact wire format and credential lifecycle, one future Node1 staging-write/verification/cleanup procedure. |

No Firebase Admin key, service-account JSON, Wi-Fi credential, Firebase API key, SIM identifier, phone number or real device secret is embedded in new code. Public synthetic keys are intentionally predictable offline fixtures and must never be provisioned.

## Authenticated identity isolation and data compatibility

Both unit and actual local emulator pipelines verify A->sid1 ALLOW, A->sid3 DENY, B->sid3 ALLOW, B->sid1 DENY. The device cannot choose a target via node_id, path or an alternate body streetlight_id; Engine.submit and Ledger.accept resolve/recheck the trusted registry. Additional fields and privileged endpoints are rejected.

Stored readings contain only current, voltage, ambient_light, power_consumption, light_status, timestamp, reading_id and streetlight_id at sensor_reading/{trustedSid}/{reading_id}. Current/voltage/power remain numbers; power is instantaneous watts and ambient_light is digital 0/1. Genuine UTC ISO/calendar parsing is required; uptime-* is invalid. The corresponding streetlight/{trustedSid}/last_seen advances only to a newer measurement UTC, never delivery/retry time.

The compatibility test calls the actual existing fault-service and energy-service pure functions. They retain their current formulas and paths. The new telemetry contract does not prove live worker freshness or GPRS throughput: fault freshness is 90 seconds, energy maximum integration gap 60 seconds. Long cellular delivery/handshake intervals need controlled runtime measurement. No energy totals, fault records, registration coordinates or dashboard functions were changed.

## Durability and ambiguity

Accepted nonces/request IDs and delivery intent are persisted in one SQLite transaction before dispatch. Separate-process races and abrupt child termination demonstrate recovery across actual process boundaries. Firebase telemetry and heartbeat use conditional REST writes; matching stored values are verified rather than overwritten. Conflicting rows stay intact.

A COMPLETE response requires both remote effects verified and the local receipt COMMIT confirmed. There is no atomic transaction spanning SQLite and two Firebase locations. Reading-only/heartbeat-only intermediate outcomes and remote acknowledgments lost after commit are recoverable. No distributed exactly-once claim is made.

200 means committed receipt; 202 means pending/not committed; 503 or disconnect means ambiguous. Retry the exact same body and operation ID. Existing authenticated receipt lookup can occur after freshness expiry, including fresh signing UTC/nonce, without another append or renewed liveness. Never fix an ambiguous write by minting a new reading ID or changing its sample timestamp.

Revocation stops new admission and dispatch checkpoints but cannot cancel a remote operation already in flight atomically. Stop/drain, reconcile and recover the same sid with a newer key version during compromise response. The durable registry stores key identifiers/versions, not key bytes.

## Firebase authorization review

The REST adapter requires an injected ordinary Firebase Authentication ID token, expected ingress UID/service/environment claims and matching project audience/issuer. Staging requires RS256 JWT shape and explicit staging host/project approval; opaque Admin/database-secret/custom-token shapes are rejected before fetch. This is a structural misuse guard, not signature verification. Firebase must verify the real ID token, expiry and permissions.

No Admin SDK, service account, application-default credential loader or databaseAuthVariableOverride is used in the new runtime. Ordinary Admin access can bypass RTDB client Rules; an adapter API alone is not IAM isolation. If a future design uses Admin override or IAM roles, its actual authority must be tested separately. See [Firebase Admin privileges and limited access](https://firebase.google.com/docs/database/admin/start) and [REST ID-token authentication](https://firebase.google.com/docs/database/rest/auth).

Real local emulator tests separately exercise direct Rules denials for wrong UID/claims/environment, unauthenticated/per-device clients and protected metadata; they also test the restricted adapter. Emulator setup/inspection uses privileged test context only against localhost. This is not proof of cloud JWT issuance, deployed IAM, operator authorization or runtime credential isolation. The service token is permitted telemetry/heartbeat for registered streetlights; per-device HMAC mapping is enforced by the ingestion engine.

Rules restrict paths, types, ranges and patterns, while the service enforces full calendar/freshness/P=VI and adapter monotonicity. A stolen ingress token can misuse its granted telemetry paths. Keep token issuance and device provisioning outside this runtime and verify least privilege before staging.

DEPLOYED FIREBASE RULES: NOT VERIFIED

No usable authorized deployed-Rules credential was configured. Phase 6 candidates remain candidates. No live Rules export, IAM change, database request or production write occurred.

Conditional create/update implementation follows [Firebase REST ETags and conditional requests](https://firebase.google.com/docs/database/rest/save-data). It does not turn multiple independent writes into a distributed atomic commit.

## Exact final validation

Commands, output and counts are retained in backend/ingestion-phase7/validation. Tests do not need or load production credentials.

| Validation | Passed | Failed | Skipped | What was actually executed |
|---|---:|---:|---:|---|
| Protocol, auth, durable disk model, concurrency, mocked staging branch and actual worker-contract pure functions | 59 | 0 | 0 | Node v24.14.0, SQLite files, real child exits/process contention; remote Firebase behavior in this suite is a model or injected mock. |
| Real certificate-verified localhost HTTPS integration | 9 | 0 | 0 | Actual TLS sockets, wrong hostname/missing trust rejection, protected ingestion, dropped response and bounded timeout/log checks. |
| Actual RTDB emulator Rules + REST ETag integration | 15 | 0 | 0 | localhost:19100, demo-luminagrid-phase7, actual Rules denials, conditional writes, A/B isolation, races, lost acknowledgment and three forced process-kill recovery stages. |
| Native C++ canonicalization/rejection | 14 | 0 | 0 | MSVC /std:c++17 /W4 /WX, exact payload/canonical vectors, bounds and invalid-field/calendar checks. Cryptography is not executed in this native suite. |

Totals: 83 passing Node tests, 14 passing native checks, 0 final failures, 0 skipped. The separate suites establish different evidence and are not all hardware/cloud tests.

ESP32 Arduino compilation: PASS, exit 0, esp32:esp32:esp32, installed core 3.3.12. Signing-only sketch uses 285,136 bytes flash (21%) and 22,132 bytes global RAM (6%). These are not memory figures for a combined TLS/GPRS production sketch. Core mbedTLS is compiled/linked; on-device signature execution is NOT VERIFIED. No flash or hardware test was performed.

Machine-readable evidence:
- validation/test-results.json and protocol_and_disk_model-output.txt, actual_localhost_https-output.txt
- validation/emulator-results.json and sanitized emulator-output.txt
- validation/compile-results.json, firmware-compile.txt, native-tests.txt
- validation/preservation-report.json and preservation-baseline.json

Intermediate validation failures were corrected: the missing-CA test initially passed undefined and inherited its trusted-CA default; it now explicitly supplies an empty trust set, with verification enabled. The first emulator run had 3 pass / 11 fail because the test inspection wrapper incorrectly expected withSecurityRulesDisabled to return its callback result and process-exit checkpoint handling was unsuitable for the networked Windows child. It now captures snapshots explicitly and externally kills checkpointed child processes. Final real Rules tests pass without loosening policy. A missing-secret dummy-key authentication edge case was also fixed and regression-tested before completion. These intermediate failures are not reported as final passes without correction.

## Preservation and changed files

The original snapshot covers 608 files across the repository, the production firmware directory and the verified Phase 5 directory. Final SHA-256 verification:
- 605 original files unchanged.
- Only the three authorized Phase 6 interpretation documents changed.
- Zero unexpected modified or missing original files; zero unexpected new files outside Phase 7.
- Production LuminaGrid_Firebase_Test.ino unchanged.
- All 528 captured Phase 5 files unchanged.
- Pre-existing Git modifications and untracked entries preserved.

[CHANGED_FILES.md](CHANGED_FILES.md) enumerates every new deliverable path and the three modified existing files. The preservation JSON retains before/after hashes. Installed node_modules and ignored sanitized emulator debug logs are local tooling artifacts, excluded from the deliverable source list. Test ledgers, build binaries and localhost synthetic private keys are outside the source tree.

No Git cleanup/commit, production Firebase operation, real credential issuance, original firmware edit, dashboard/backend-route change, deployed Rules/IAM change, flashing or deployment occurred.

## Remaining blockers and safe progression

1. Review the ADR/protocol and obtain an authorized read-only staging/deployed Rules and IAM assessment. Choose a separate staging database, service hostname and restricted real ID-token issuer/refresh path. Current cloud Rules/IAM are NOT VERIFIED.
2. Finish operations design: production-grade secret provider/admin provisioning separation, protected per-board key storage and rotation, persistent local ledger volume, backup rollback protection/retention/capacity, supervisor, bounded global concurrency, monitoring and certificate renewal. Node 24.14 node:sqlite is experimental and requires a pinned/reviewed hosting decision. Do not deploy the ledger on OneDrive/network/ephemeral storage.
3. Prepare a separately approved Node1 staging firmware integration preserving the verified TLS transport. Validate autonomous secure DNS/trusted UTC, cryptographic nonce entropy, durable retry identity, GPRS recovery and combined memory/timeout/throughput limits. Existing signing prototype has no transmission path and no physical validation.
4. Only after those prerequisites and explicit approval, perform the single Node1->sid1 staging operation in STAGING_WRITE_RUNBOOK.md, verify stored values/idempotency/cross-node denial independently, and execute approved staging-only cleanup. No public write exception or unrestricted Admin runtime is permitted.

The isolated Phase 7 implementation is ready for review and controlled staging preparation. It is not a claim that hosted ingestion, cloud IAM enforcement, physical HMAC signing or live Firebase telemetry has been verified.
