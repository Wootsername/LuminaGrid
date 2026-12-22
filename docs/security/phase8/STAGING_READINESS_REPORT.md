# LuminaGrid Phase8 staging-readiness report

Date: 2026-11-18 (Asia/Manila). Result: isolated integration and local staging preparation PASS. Physical authenticated cellular execution, cloud security readiness and a live staging telemetry write remain NOT VERIFIED. No deployment, flashing, real credential issuance, deployed Rules/IAM change or live Firebase request/write occurred.

## Deliverables and exact location

New standalone Arduino sketch:
C:\Users\ASUS\OneDrive\Documents\Arduino\LuminaGrid_GPRS_Secure_Ingestion_Isolation\LuminaGrid_GPRS_Secure_Ingestion_Isolation.ino

New backend/test additions: backend/ingestion-phase8/.
New documentation: docs/security/phase8/.

Read ARCHITECTURE_AND_OPERATIONS.md for transport/protocol/queue/credentials/hosting; HARDWARE_VALIDATION_RUNBOOK.md for the proposed first non-writing test; FIRST_WRITE_AUTHORIZATION_CHECKLIST.md for a later separate write decision; CHANGED_FILES.md and validation/created-files.json for exact files and preservation.

All existing sources and uncommitted work are preserved, including the complete Phase7 implementation and its validation files. The original production sketch and verified Phase5 project are unchanged.

## Identity and physical milestone

The owner confirms the current test ESP32/SIM800L is physical Node1, intended logical node001, Firebase key string"1", numeric streetlight_id1. Its existing production NODE_ID=node003 / STREETLIGHT_KEY="3" / STREETLIGHT_ID=3 record legitimate firmware reuse while adding a Firebase node. They are preserved, not treated as intrusion or proof of a second physical Node3. Owner intent is not cryptographic attestation.

Existing operator hardware evidence remains demonstrated:
GPRS success; TCP established827ms; TLS completed8435ms/error0; CA chain and full hostname verified; complete Firebase HTTP401; verified cleanup. Its temporary operator IPv4 workaround remains historical evidence. No Phase4/5 connectivity diagnostic was repeated. These facts establish secure endpoint reachability, not authenticated telemetry.

Synthetic A->node001/sid1 and B->node003/sid3 remain independent offline fixtures. No real Node1/Node3 credential has been issued in this phase.

## Implementation and evidence by file/function

| File/function | Behavior |
|---|---|
| SigningCore.h, SyntheticVectors.h | Byte-identical Phase7 copies; exact existing canonical body/request and fixed audience, not a competing signature protocol. |
| ClientCore.h: Endpoint::valid, signedRequest | Explicit host allowlist/audience/CA-fingerprint profile; numeric TCP routing separated from full TLS/HTTP hostname; bounded Phase7 HMAC headers. |
| ClientCore.h: HttpResponse::feed/committed/classification | Complete bounded explicit framing and exact operation-ID receipt verification; pending/ambiguous replies never become a commit. |
| PersistentOperation.h: Journal::prepare/load/markCommitted | One-operation two-slot NVS journal; stable original body/timestamp/reading ID/request ID, CRC/generation/readback, no automatic replacement/erase/retry. |
| TransportCore.h: Diagnostic::inspect/activate/connect/cleanup | Adapted Phase5 modem/session ownership, current-carrier preflight, owned GPRS context and bounded cleanup. Old Firebase probe removed. |
| BoardTransport.h: BoundedPlainClient, BoardSecurePath::tcpConnect/tlsConnect/stop | Reused UART ownership/single plain-TCP dial, ESP32 BearSSL CA/full-host/SNI/time/TLS1.2 and cleanup architecture. |
| .ino: MbedCrypto, NvsStore, IngestionApplication::send, setup/report | Combined signing, post-TLS fresh auth time/nonce, persistent retry, request/receipt and requested safe Serial fields; one run only. |
| backend/ingestion-phase8/src/service.cjs: Controller::run/submit/drain | New default receipt-only policy on original Phase7 contract, bounded admission and orderly shutdown. No deployed backend route change. |
| createLocalService | Original Phase7 HTTPS listener wrapped with exact HTTP Host enforcement; localhost binding; no cloud/public bootstrap. |

The default sketch has an empty endpoint/root profile and disabled network credential gate. Public synthetic credentials and fixture samples are explicitly offline only. The gate blocks before diagnostic UART/journal/network activity. The binary nevertheless retains the full TLS/signing/transport application: ELF inspection confirms BoardSecurePath::tlsConnect, IngestionApplication::send, MbedCrypto::hmac and br_ssl_client_reset are linked.

No actual staging hostname, permanent IP or certificate is invented. A future approved operator IPv4 is a TCP destination only; the actual configured full DNS hostname remains SNI, certificate identity and HTTP Host. Its exact allowlist profile maps to the unchanged Phase7 audience luminagrid-phase7-staging-v1. No host is added to the signature; never reuse credentials across separately trusted endpoints with that same audience.

## Guaranteed non-writing preflight

Ordinary Phase7 telemetry POST can create a record when its ID is unknown. It cannot safely serve as a guaranteed non-writing probe just because the client expects an existing receipt.

The new isolated receipt-only Controller uses the same Phase7 method/path/headers/HMAC/body but never invokes Engine.submit, Ledger.accept or storage writes. It checks active registry/key/sid, fresh signing UTC and exact body digest against an existing receipt. Unknown receipts return authenticated404 receipt_not_found without nonce/outbox/Firebase/heartbeat mutation. Matching receipts return their existing status, including200 committed, without dispatch or heartbeat renewal.

This is a reviewed policy extension, not another unauthenticated endpoint or a new HMAC protocol. The code supplies only localhost test composition. Hosting the proposed receipt-only service and provisioning a real test credential require separate approval. Keep independent recovery/dispatch paused/quiescent during the first non-writing hardware test; unrelated background work must not be mistaken for request side effects.

## Final automated validation

| Suite | Passed | Failed | Skipped | Evidence scope |
|---|---:|---:|---:|---|
| Phase8 controller policy unit tests | 6 | 0 | 0 | Synthetic temporary SQLite/disk model; defaults, no-write receipt miss, fresh auth, startup and shutdown. |
| Native C++ signing/client/journal/session tests | 47 | 0 | 0 | Actual shared C++ canonicalization, BCrypt SHA/HMAC against Phase7 vectors, bounded parser, torn-store models, hostname limits, mocked modem/session cleanup. |
| Real localhost TLS1.2 + actual RTDB emulator integration | 26 | 0 | 0 | Native-produced signed requests over real verified TLS, original Phase7 engine/ledger/restricted adapter and actual local Rules/ETags, native receipt parsing. |

Totals:79 passing checks/tests,0 final failures,0 skipped. Native, actual local network/emulator and physical/cloud evidence are deliberately separated.

The complete local path includes native C++ Node1 signing -> verified TLS1.2/SNI -> Phase7 authentication -> trusted sid1 mapping -> durable SQLite -> restricted ordinary synthetic-ID-token REST -> actual emulator Rules -> eight-field reading/heartbeat -> native receipt verification.

Coverage includes Node3 independent mapping; bidirectional cross-node denial; invalid signature/version/revocation; signed-body tampering; expired signing UTC; oversized body; duplicate operation; complete-commit acknowledgment loss; delayed processing/503; actual202 pending and lease recovery; wrong TLS hostname/CA; wrong HTTP Host; protected Firebase denials; heartbeat monotonicity; event/status-only logs; bounded concurrency/drain; SQLite WAL/FULL; consistent-backup rollback limitation; and an actual server process externally killed after remote append, followed by same-operation durable recovery.

This does not run SIM800L, ESP32 UART, ESP32 mbedTLS, BearSSL handshake or NVS flash on hardware. Node TLS carries native request bytes in local integration. A C++ host store model is not an ESP32 power-cut test. Cloud-issued JWT verification/IAM is not established by emulator mock tokens.

Exact artifacts under backend/ingestion-phase8/validation:
- unit-results.json / unit-output.txt
- native-results.txt / native-compile.txt
- e2e-results.json / e2e-output.txt
- compile-results.json / esp32-compile.txt
- resource-evidence.json
- staging-preflight.json
- preservation-baseline.json / preservation-report.json / created-files.json

An initial emulator launch rejected a Rules file outside its project directory; it was corrected by a byte-identical Phase8-local copy. No Rules were weakened. Additional native CLI verification, malformed-response, host-boundary, Host-policy and explicit202 tests were completed before the final passing run. No unavailable hardware/cloud test is counted as passing.

## Combined ESP32 compilation/resources

Final build: PASS, exit0, esp32:esp32:esp32, installed core3.3.12, explicit project-local library pins. No upload.

- Flash:484,776 bytes,36% of1,310,720.
- Global RAM:65,484 bytes,19% of327,680; compile-time remainder262,196 is not measured runtime free heap.
- Linked ESP_SSLClient object:37,360 bytes, including static TLS record buffers16,709+16,469=33,178 bytes. This is a static floor, not peak TLS memory.
- Packed persistent record:767 bytes; two logical copies1534 bytes before NVS overhead.
- Canonical payload<=512; signing buffer768; request<=1536; response wire<=2304; metadata<=2048; line<=256; protected JSON body<=256.
- Full configured hostname<=253 bytes; reviewed local TLS storage254 bytes; exact253 accepted/254 rejected in native tests.
- Free-heap guard before TLS100,000 bytes. Additional certificate parsing/RSA/TLS contexts, stack, allocation overhead and fragmentation remain unmeasured. A conservative guard is not a guarantee every chain will fit. Reduced journal stack copies and one-time response-header parsing limit avoidable allocations.
- TCP75s; TLS handshake90s; TLS wrapper I/O15s; application receive budget45s; AT default5s; GPRS activation90s; attachment80s; context cleanup65s; operator IPv4 freshness120s before dial.
- Underlying blocking calls can consume their own timeout budget inside an outer loop; application deadlines are not independent preemptive hard real-time limits. No infinite retry loop exists.
- TinyGSM0.12.0; ESP_SSLClient3.1.3 with identical local correction; SHA/HMAC core mbedTLS3.6.6. BearSSL is the vendored snapshot inside that pinned wrapper; an independent release tag is NOT VERIFIED.

resources.py verifies all424 copied dependency files match Phase5 and the Phase7 signing core/vectors match byte-for-byte. Memory figures belong to this combined synthetic isolation binary, not the earlier signing-only sketch and not final sensor/relay/SMS production firmware.

## Retry durability and hosting assessment

The client's journal prepares/readbacks the same body/operation before sending and persists completion only after a complete matching committed receipt. Fresh authentication UTC/nonce never changes the original sample time.202/503/disconnect/invalid reply preserves the pending operation. Tests demonstrate interrupted preparation/commit models and backend real-process recovery. No network exactly-once claim is made.

This is one controlled diagnostic operation, not a production-grade continuous queue. No automatic erase/dequeue or high-rate flash loop is included. Physical NVS power-cut testing, endurance/full-partition handling, secure storage and multi-node continuous queue/backpressure remain blockers. Source preserves only public synthetic samples/credentials; measured sensor/provider integration is not claimed.

The service retains Phase7 SQLite WAL/FULL, durable nonce/outbox/receipt and restricted conditional Firebase writes. New application admission is bounded(default4,max16), with no admission wait queue and drain on shutdown. A backup test demonstrates an old ledger snapshot lacks a newer nonce: backup rollback is a security/reconciliation event, not transparent restart.

Recommended hosting is a reviewed single host with persistent local volume/fsync semantics, supervision, backup/rollback barrier, missing-ledger refusal, storage monitoring and retention. Do not deploy on OneDrive, ephemeral storage, unreviewed network filesystem or multi-host shared SQLite. Node24.14 node:sqlite is experimental and hosting approval is pending. If persistence cannot be guaranteed, design/test a managed transactional alternative such as PostgreSQL separately; none is implemented/validated here. See ARCHITECTURE_AND_OPERATIONS.md for limits, including in-flight revocation and remote/local non-atomic commits.

## Staging-cloud preflight

DEPLOYED FIREBASE RULES: NOT VERIFIED

No configured Firebase service-account/application-default/database-url/token environment or local service-account file was available. No live cloud probe was performed. Staging project/database/region/service hostname, current deployed staging/production Rules, cloud IAM, token issuer/refresh and actual runtime credential isolation are NOT VERIFIED.

Expected ordinary service identity is phase7-ingress with service=telemetry-ingress and environment=phase7-staging claims for the explicitly approved staging project. Actual token authenticity/expiry and deployed authorization must be enforced by Firebase; structural JWT checks and unsigned emulator tokens are not cloud proof. No Admin bypass was used.

Allowed writes remain sensor_reading/{trustedSid}/{reading_id} and streetlight/{trustedSid}/last_seen. User/role/authz/maintenance/fault/energy/backend-state/other streetlight metadata paths are denied by the local candidate. Existing eight telemetry field names/types, instantaneous watts, digital LDR and UTC timestamps are preserved. No dashboard, worker formulas/paths, faults or energy totals changed.

The operator setup/provisioning proposal is in ARCHITECTURE_AND_OPERATIONS.md. The real endpoint/trust profile, protected Node1 test-only credential provider, token broker/refresh, reviewed hosting and physical time/DNS/resource evidence must exist before hardware authorization. No existing public fixture may be promoted by simply changing a flag.

## Preservation and completion status

CHANGED_FILES.md and created-files.json enumerate every new path, including the424 pinned dependency copies. The before/after snapshot protects657 original files, with zero edits to existing files in Phase8; all657 were confirmed byte-identical. Original production identity values, all528 verified Phase5 files, the entire existing Phase7 implementation/validation, dashboard/backend files and pre-existing Git changes remain intact.

No real credentials, signatures, SIM identifiers, private addresses or protected response bodies are printed in runtime logs. Synthetic raw wire fixtures used for native tests remain in task Temp storage; validation logs contain test names and safe results only.

Phase8 local preparation is complete. Hardware/cloud readiness is BLOCKED by explicit unresolved prerequisites, not asserted from a compiler or emulator. Next steps are authorized staging security/hosting setup, separate real test-only provisioning/profile integration, then the reviewed non-writing hardware check. A first measured staging telemetry write remains a later separately authorized milestone.
