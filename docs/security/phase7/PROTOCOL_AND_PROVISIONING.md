# Phase 7 protocol and provisioning

This protocol is implemented in backend/ingestion-phase7/src/protocol.cjs, ledger.cjs, engine.cjs and https-service.cjs. Only public synthetic fixtures exist; no real key has been issued.

## HTTP contract

POST /v1/device/telemetry over certificate/hostname-verified HTTPS. No query string or redirects. Content-Type: application/json; explicit Content-Length <=512 bytes; no chunked transfer, content encoding or duplicate headers. Allowed additional transport headers: Host, Connection, User-Agent. The listener rejects other headers, including arbitrary forwarding headers; a future reverse proxy needs an explicit contract review.

Required headers:

| Header | Value |
|---|---|
| X-LG-Device-Id | opaque ASCII identifier, 1..64 alphanumeric/underscore/hyphen |
| X-LG-Key-Id | versioned key identifier, same character bounds |
| X-LG-Key-Version | positive decimal string, 1..9 digits, no leading zero |
| X-LG-Timestamp | genuine UTC ISO, seconds or exactly three fractional digits |
| X-LG-Nonce | 128-bit random value encoded as 32 lowercase hexadecimal characters |
| X-LG-Request-Id | durable operation identifier, 32 lowercase hexadecimal characters |
| X-LG-Signature | 32-byte HMAC digest encoded as 64 lowercase hexadecimal characters |

The endpoint has the fixed audience luminagrid-phase7-staging-v1. Before any deployment/production audience, define a new protocol/credential scope; synthetic staging signatures must not authorize a production service.

Sign UTF-8 bytes with LF separators, no CR, including the final LF:
~~~
LUMINAGRID-HMAC-SHA256-V1
luminagrid-phase7-staging-v1
POST
/v1/device/telemetry
{deviceId}
{keyId}
{version}
{UTC signing timestamp}
{nonce}
{requestId}
{lowercase SHA-256 of exact canonical body}
~~~

HMAC-SHA-256 uses a unique 32-byte per-device secret. Verification uses timingSafeEqual on fixed 32-byte digests. Metadata format and lengths are checked first. Unknown, revoked, missing-secret and wrong-version identities fail closed; an all-zero dummy comparison key never authenticates a missing provider result. Provider failures/timeouts produce bounded generic failure, without logging the underlying error or key.

## Canonical eight-field body

UTF-8 ASCII-compatible JSON, fixed order, no extra whitespace or duplicate/extra fields:
~~~json
{"current":1.800,"voltage":12.00,"ambient_light":1,"power_consumption":21.60,"light_status":"ON","timestamp":"2026-11-18T00:00:00.000Z","reading_id":"r_1_abcd","streetlight_id":1}
~~~

That timestamp is an offline vector, not a staging write. Current uses exactly 3 decimal places; voltage and instantaneous watts use 2; other numeric fields are integers. They remain JSON numbers when stored; fixed wire formatting does not change the existing Firebase field types. The service rejects noncanonical wire bytes rather than ambiguously reserializing them. Callers must quantize before signing; the C++ prototype uses scaled integers.

Validation: 0..10 A, 0..30 V, 0..300 W; digital ambient_light 0/1; ON when voltage>=3 and current>=0.5, otherwise OFF; power within 0.1 W of current*voltage. These are proposed pilot envelope checks, not new calibration evidence. reading_id is r_<digits>_<lowercase hex>, <=64 chars, reserved durably per sid. streetlight_id is an integer 1..999999 and must match the trusted registry. UTC is parsed with a real calendar round-trip; uptime-* is rejected. No fields are added to stored telemetry.

For a new operation, signing time may be at most 120 seconds old or 15 seconds ahead of server UTC; measurement time at most 90 seconds old or 15 seconds ahead. This intentionally rejects newly submitted old backfill instead of making it appear live. A durable, previously accepted operation can be recovered later using its stored measurement time. Backfill needs a separately designed contract.

Writes are limited to sensor_reading/{trustedSid}/{reading_id} and streetlight/{trustedSid}/last_seen. Heartbeat uses measurement UTC, never retry time. Backend fault freshness is currently 90 seconds; energy integration rejects gaps beyond 60 seconds. Schema compatibility tests invoke the actual worker pure functions, but end-to-end worker timing over GPRS is NOT VERIFIED. Two-second telemetry and five-second heartbeat eligibility in existing Wi-Fi firmware are not proven cellular throughput.

## Responses and retransmission

| Status | Meaning and action |
|---|---|
| 200 committed | Remote reading and heartbeat verified; local COMPLETE receipt committed. replay=true may identify an existing receipt. |
| 202 pending_not_committed | Durable operation exists but is pending/leased; retry with the same ID/body. |
| 400/404/413/422 | Malformed headers, contract, size, schema or new-request freshness failure. Correct the cause; do not relabel an ambiguous prior write. |
| 401/403 | Authentication or cross-node/revocation rejection. Stop and investigate provisioning. |
| 409 | Reused nonce under another operation, changed body under same ID, reading-ID collision or conflicting stored value. Do not overwrite. |
| 429 | Rate/queue admission limit. Back off. |
| 503 commit_not_confirmed | Ambiguous/transient result, including bounded processing timeout. Reuse the same request ID and exact body; do not assume no write happened. |

Client disconnect cannot roll back a durable remote/local commit. The HTTP response budget is 15 seconds; delivery may finish afterward, so retrying the durable operation is essential. Token/fetch stages are individually bounded; adapter CAS loops have at most three attempts. Recovery backoff is 2..60 seconds. Claim leases last 120 seconds.

An exact previously accepted receipt can be authenticated after freshness expiry without another write. Retrying it with a new signing timestamp/nonce is allowed, but retaining the body and request ID is mandatory. A new operation reusing a recorded nonce is denied after process restart. There is no network exactly-once guarantee.

## Provisioning, rotation, revocation and compromise recovery

Ledger.provision({deviceId,logicalNode,sid,keyId,version}) is a trusted local administrative API, not an HTTPS route. It inserts immutable device/sid ownership and rejects duplicates. Never accept self-enrollment metadata from telemetry. Four boards require four inventoried mappings; MAC/chip labels and the owner's physical Node 1 declaration are inventory, not independent attestation.

1. In a separate controlled provisioning process, generate a fresh random 32-byte secret for each physical board. Public fixtures must never be reused.
2. Put key material in a protected provider/secret store; insert only identifiers, sid and active version in the durable registry. Verify physical handoff and Node1 -> node001/"1"/1.
3. Verify both cross-node denials with synthetic or separately authorized test identities before permitting staging writes.
4. Ledger.rotate advances the version/key identifier on the same sid. It never reactivates a revoked identity and never changes streetlight ownership. No automatic old-key overlap is provided; coordinate a pause/drain/device update and retain prior receipts. Pending old-version deliveries stop.
5. Ledger.revoke disables new admission and dispatch checkpoints. Stop/drain the runtime for incident response because a remote operation may already be in flight.
6. Reconcile pending/ambiguous records; remove compromised key access and address service-token exposure separately. Ledger.recover requires an already revoked identity and a strictly newer version, reactivating only the same sid. Physically reprovision the intended board, verify new-key authentication and old-key rejection. Node 3 data is never deleted/reassigned to repair Node 1.
7. Record non-secret audit events and key-version retirement/backup policy. Existing implementation does not automate key issuance, vault access, admin authorization, rotation orchestration or real token refresh.

The SQLite metadata methods are not a credential authority or production admin interface. Losing the ledger requires a recovery plan, not silent initialization. Restoring an old backup can resurrect obsolete registry/replay state; rotation and reconciliation are required before resuming.

## Firmware prototype

backend/ingestion-phase7/firmware/LuminaGrid_Phase7_Signing_Prototype contains SigningCore.h, generated public SyntheticVectors.h and the standalone .ino. Core ESP32 mbedTLS supplies SHA-256/HMAC; no additional Arduino library is needed. The sketch prints only synthetic PASS/FAIL labels, performs no network/modem/sensor/relay operation and has no credential output. It compiled for esp32:esp32:esp32/core 3.3.12. Native C++ tests check byte-for-byte canonicalization and rejection; ESP32 mbedTLS runtime execution is NOT VERIFIED.

No upload command is authorized in this phase. Do not flash public fixtures as a staging identity. Integrating with the existing ESP32-managed TLS transport requires a separate approved sketch, fresh staging-host trust review, secure entropy and durable retry-state handling. Preserve UART2 RX16/TX17, 9600 baud, full SNI, CA/hostname validation, TLS 1.2 and SIM800L plain TCP. Never use setInsecure(), certificate bypass, hardcoded production IPs or modem HTTPSSL as a substitute.
