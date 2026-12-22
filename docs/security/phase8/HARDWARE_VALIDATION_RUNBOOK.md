# Proposed Node1 physical validation: NOT EXECUTED

This is a future operator procedure, not authorization to upload, host, provision credentials or write data now. The current sketch is deliberately unconfigured and cannot make a network request with its public offline credential provider.

## Prerequisites and approvals

- Confirm the physical board is owner-declared Node1, intended node001/string sid"1"/numeric1. Preserve existing node003 production source and all Node3 records.
- Approve a separate isolated staging service and database. Record exact project, staging RTDB region, HTTPS service hostname and reviewed receipt-only policy version. No endpoint or certificate has been supplied in this phase.
- Inspect actual deployed staging Rules/IAM through authorized read-only tooling. Record issuer, service UID/claims, token refresh/revocation and protected-path denials. Candidate Rules/local emulator success alone is insufficient.
- Separately approve test-only device provisioning and implement the real credential provider replacing the offline fixture path. No public synthetic key may be sent to an actual hosted environment. No Admin/service-account credential may be placed on ESP32.
- Obtain the service endpoint's official or independently trusted root certificate, validate it and its DER SHA-256 independently, and configure exactly that root/hostname. Require full SNI/hostname validation and TLS1.2. Never reuse the Firebase GTS root just because Phase5 used it; this is a different service.
- Review the one-operation NVS journal, storage namespace and any pre-existing record. Do not erase/reset it to fix an ambiguous outcome. NVS power-cut recovery and continuous-queue wear are not yet physically verified.
- Finish the controlled lab profile review: exact allowlisted hostname mapped to the fixed Phase7 audience, endpoint approval, explicit synthetic-to-test-provider replacement and service receipt-only policy. Changing a flag alone is insufficient.

The original firmware, Phase5 project and dashboard/backend routes remain untouched. No automatic upload command or public endpoint is provided.

## Upload and inputs after separate approval

1. Open C:\Users\ASUS\OneDrive\Documents\Arduino\LuminaGrid_GPRS_Secure_Ingestion_Isolation\LuminaGrid_GPRS_Secure_Ingestion_Isolation.ino. Preserve/pin its project-local TinyGSM0.12.0 and corrected ESP_SSLClient3.1.3. Compile for esp32:esp32:esp32/core3.3.12 using the documented explicit --library paths. Do not use a global unpatched SSLClient copy.
2. Only after explicit hardware-upload approval, select the correct physical ESP32 board/COM port in Arduino IDE and upload this separate sketch. No upload was performed during Phase8.
3. Wiring: SIM800L TX->ESP32GPIO16 (UART2RX); SIM800L RX<-ESP32GPIO17 (UART2TX); common ground and the previously validated module power arrangement. Modem9600 baud8N1; Serial Monitor115200. Do not change relay/sensor wiring for this isolated test.
4. Use the approved endpoint/credential profile and reviewed server receipt-only mode. The unconfigured delivered build should print BLOCKED and the safe NOT VERIFIED report, without starting diagnostic UART/journal/network work.
5. For the later configured build, power-cycle the modem only as an operator action and enter POWER_CYCLED with newline within120seconds. The sketch still protects any active TCP/IP/PDP/SAPBR sessions; it does not assume a power cycle resets settings.
6. Obtain UTC Unix seconds from a known reliable independent clock, explicitly treating this as temporary laboratory time. Enter UTC <10 decimal digits> within120seconds. This is operator-attested UTC, not autonomous secure time.
7. On a trusted desktop resolve the exact approved ingestion DNS hostname freshly, using Resolve-DnsName -Type A <approved-hostname>. Enter IPV4 <fresh public IPv4> within60seconds. Keep values out of pasted logs. Do not use a Firebase address, previous run's address, private/local target or remembered IP. Dial must begin within120seconds of accepted input; expiration stops safely. Numeric destination is only the TCP route; the full configured hostname remains TLS SNI/certificate identity and HTTP Host.
8. Allow one run only. No SMS, Firebase direct request, modem SSL, DNS-server change, firmware update, hidden reconnect or automatic retry occurs. A receipt-only request must not append telemetry, reserve a new nonce/outbox or renew heartbeat.

The operator DNS/UTC workaround is temporary laboratory preparation. Autonomous DNS and trusted time remain pilot blockers; do not call this an independently operating cellular node.

## Expected report

Default delivered build: preflight BLOCKED; signing self-test may report PASS when physically executed, but all network/server/commit milestones remain NOT VERIFIED and production write is NOT ATTEMPTED. No actual Serial hardware output was observed by the agent.

An approved configured receipt-only run should use these fields:
~~~
--- LUMINAGRID SECURE INGESTION VALIDATION ---

PHYSICAL NODE: NODE 1 (operator-declared)
INTENDED LOGICAL ID: node001
AUTHORIZED STREETLIGHT ID: 1 (intended; server registry determines authorization)

GPRS ACTIVATION: <observed>
TCP CONNECTION: <observed>
TLS HANDSHAKE: <observed>
CERTIFICATE CHAIN VERIFICATION: <observed>
HOSTNAME VERIFICATION: <observed>

DEVICE SIGNING INITIALIZATION: <observed>
CREDENTIAL SOURCE: <approved test provider; delivered build is offline fixture only>
CREDENTIAL VERSION: <non-secret version>
REQUEST CANONICALIZATION: <observed>
REQUEST SIGNATURE GENERATED: <observed; value hidden>
SERVER AUTHENTICATION RESULT: <observed>

INGESTION HTTP STATUS: <observed>
REQUEST ID / NONCE: HIDDEN
TELEMETRY COMMIT RESULT: <receipt evidence or NOT VERIFIED/NOT ATTEMPTED>
HEARTBEAT COMMIT RESULT: <receipt evidence or NOT VERIFIED/NOT ATTEMPTED>
DURABLE RECEIPT STATUS: <observed; no protected response body>

ESP32 FREE HEAP BEFORE TLS: <observed>
ESP32 MINIMUM FREE HEAP: <observed>

TLS CLEANUP: <observed>
TCP CLEANUP: <observed>
GPRS CLEANUP: <observed>
OVERALL CLEANUP: <observed>

DEVICE AUTHENTICATION MILESTONE: <observed>
STAGING TELEMETRY WRITE MILESTONE: NOT VERIFIED
PRODUCTION TELEMETRY WRITE: NOT ATTEMPTED
DONE
~~~

404 receipt_not_found from the authenticated receipt-only policy demonstrates a valid accepted identity/query, not a telemetry commit. It must leave ledger nonce/outbox and Firebase reading/heartbeat unchanged. 200 committed requires an existing matching durable receipt and does not prove a new write occurred in this hardware run. 202 is pending;503/timeout/disconnect is ambiguous. Never generate a new operation/body timestamp just because an acknowledgment was lost.

The delivered synthetic provider labels are honest: a future provisioning change must update provider metadata/reporting as part of its review. No physical device-authentication or staging-write milestone is established by compilation or local tests.

## Failure, cleanup and evidence

- Stop on signature/key-version/sid rejection, wrong certificate/hostname, unknown endpoint, bad UTC, inadequate heap, stale IP or corrupt journal. Do not bypass trust, enable modem SSL or change APN/DNS to continue.
- Preserve the pending operation exactly after202/503/transport ambiguity. A later manually approved run uses fresh signing UTC/nonce and the original body/request ID. Do not erase NVS, mint another reading or change its timestamp. A genuinely new sample older than90seconds requires explicit reconciliation rather than relabeling.
- The reused transport cleanup stops TLS/plain TCP, closes only its owned context, confirms IP INITIAL and restores observed volatile socket modes, attachment and echo when safe. Existing active sessions are protected. No automatic modem reset occurs.
- If UART framing/context cleanup is uncertain, report NOT VERIFIED. Isolate the modem from production use and let the operator recover/power-cycle under the existing hardware procedure. Calling stop() alone does not prove peer close_notify.
- Retain only the allowlisted Serial fields and redacted operator evidence. Do not publish addresses, credentials, signatures, nonces/request IDs, SIM identifiers or response bodies.
- Independently inspect staging stored values/counts/heartbeat and ledger counts before/after the receipt-only check. No new record is expected. Record measured minimum heap, duration, cleanup and power behavior.
- A telemetry-write test is a separate authorization event using FIRST_WRITE_AUTHORIZATION_CHECKLIST.md. Do not enable a public write exception or Admin runtime to make the first test pass.
