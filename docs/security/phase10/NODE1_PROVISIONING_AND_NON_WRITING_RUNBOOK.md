# Node1 provisioning and first non-writing hardware runbook

NOT EXECUTED. No real key was generated/issued, no firmware changed or compiled, no ESP32 flashed and no physical HMAC test performed in Phase10.

## Identity and preserved milestones

Owner-declared physical Node1 maps to node001 / Firebase string sid"1" / numeric streetlight_id1. The legitimate reused node003/"3"/3 in the existing production sketch remains untouched; synthetic Node3 tests do not prove that a second physical board exists.

Preserve the established operator hardware milestone: SIM800L GPRS, ESP32-managed TLS with validated chain/hostname, Firebase HTTPS401 response and cleanup. That401 demonstrates a reachable authenticated TLS endpoint and a rejected Firebase application request, not successful Firebase authorization or telemetry creation. Do not repeat general TCP/DNS/GPRS tests.

The existing isolated Phase8 sketch at C:/Users/ASUS/OneDrive/Documents/Arduino/LuminaGrid_GPRS_Secure_Ingestion_Isolation/ remains a public-synthetic prototype, with empty endpoint and networkCredentialProvisioned=false. initializeTrust, operationScope, syntheticSelfTest, report and setup must be considered together when integrating a real provider later. Updating one gate or key literal is insufficient. The prior484,776-byte flash/65,484-byte RAM build is preserved evidence; it was not rerun. Physical BearSSL/HMAC/NVS execution and peak memory remain NOT VERIFIED.

## Provisioning ceremony (later separate authorization)

1. Confirm actual board custody privately; never treat chip/MAC/SIM identifiers as an HMAC credential or print them.
2. Approve staging identity, exact endpoint/audience, test window, key custody/expiry and compromise recovery. Confirm sid1 belongs to Node1; do not delete Node3 or reassign it.
3. On an authorized private provisioning workstation use a CSPRNG for a fresh32-byte HMAC key. Do not reuse public fixtures, derive from SIM identifiers, place bytes in source/chat/Serial/argv or issue Firebase credentials to ESP32.
4. A SEPARATE trusted administrative process uses existing Phase7 Ledger.provision to bind opaque device/key IDs, logicalNode node001, sid"1", explicit version. It may create a staging ledger only under that later provisioning approval. The receipt server itself will never initialize one.
5. Place bytes only in the reviewed protected provider source; configure device-specific opaque reference/version. Independently verify provider revocation and registry binding. Deny public synthetic material. Protect device storage; irreversible secure-boot/eFuse changes need their own review.
6. Prepare a NEW isolated firmware integration only after approval; preserve existing production/Phase5/Phase8 sketches. Replace every synthetic identity/key/scope/reporting use consistently, retain exact Phase7 canonicalization, TLS chain/hostname/SNI and HTTP Host, and preserve the one-operation journal.
7. Review any pending journal/body/IDs before use. Do not erase uncertain operations, substitute a fresh sample for an existing receipt query, or mark a404/202 as committed. Key issuance, driver implementation, deployment and firmware upload are distinct approvals.

## Preconditions before one physical receipt query

- Actual approved host/chain/root and patched runtime verified; public route separately authorized. Protected provider integrated; synthetic CLI absent from hosted process.
- Existing compatible staging ledger is pre-provisioned; startup succeeds read-only/query-only with the expected inode-bound lock and no Firebase credential environment or module.
- All independent recovery/dispatch, broad backend workers and administrative writes are stopped/quiescent for the test window. Record their stopped state; the receipt listener cannot stop an unrelated process.
- Independently take consistent private before snapshots/counts/checksums of devices, requests and nonces, with existing pending-operation state. Confirm no new request/nonce or state transition after the test.
- If an approved staging database already exists, an authorized independent observer records sensor_reading and streetlight/last_seen before/after without giving the receipt process Firebase access. No project means remote no-write evidence is NOT VERIFIED, rather than fabricated. No production observation/write is part of this procedure.
- Approve redacted evidence collection: no body, signature, nonce/request ID, device ID, address, credential or arbitrary exception output. Use a quiet isolated one-request window and safe server decision/lifecycle events.
- Supply a freshly resolved temporary endpoint IPv4 and trusted current UTC using the established bounded operator-input procedure; numeric IP is routing only, while TLS/HTTP identity remains the exact hostname. Do not invent a permanent IP or bypass failed trust.

## Execute once, after upload/test approval

1. Start the approved receipt-only deployment and confirm its safe ready event and no dispatch/recovery capability. Keep independent workers stopped.
2. Upload only the separately reviewed isolated test artifact after explicit authorization. UART2RX16/TX17,9600baud and Serial115200 remain preserved hardware configuration; no SMS/Firebase upload or telemetry worker is added.
3. Send exactly one correctly signed Phase7 receipt query using an unknown operation under the provisioned Node1/sid1 binding.
4. Require BOTH HTTP404 receipt_not_found and the server event {event:"receipt_decision",decision:"authenticated_receipt_not_found",status:404}. A404 alone is inconclusive: wrong_route and authentication/schema errors must never count as success.
5. Require verified client certificate chain/hostname/SNI and bounded response parsing. Authentication proves key possession and server-side binding, not physical attestation or sensor truth.
6. Independently compare all before/after ledger rows/counts/checksums and any approved remote observations. No nonce, request/outbox, telemetry or heartbeat change is allowed. Existing pending receipts must remain pending and unmodified.
7. Stop/drain, verify lock cleanup and modem cleanup. Document client receipt outcome separately from server evaluation; a dropped response does not negate a completed safe evaluation.
8. Record operator-confirmed hardware milestone only after its actual redacted hardware log exists. This task's physical result remains NOT VERIFIED.

Expected existing receipt behavior is200 committed/replay=true or202 pending_not_committed, with no delivery attempt. Preserve pending journal state on202; do not acknowledge it as committed. For wrong keys/signatures/sid expect rejection and a safe corresponding event, never a new record.

## Abort and recovery

Abort on failed TLS, untrusted endpoint, unexpected committed result for an unknown operation, any no-write mismatch, provider failure or unknown worker state. Close ingress and preserve private evidence; do not reset the ledger, clear the device journal, weaken TLS or retry automatically. Prove all writers stopped before stale-lock or backup work. Later authorized revocation/rotation uses the existing administrative APIs with strictly increasing version; never silently rebind Node1 to sid3.

The next milestone after a successful operator-verified authenticated404 is review of the later writing architecture/blockers, not automatic Firebase telemetry. Four-node autonomous operation, secure time/DNS, cellular recovery, key custody, journal endurance and power-cut behavior require additional validation.
