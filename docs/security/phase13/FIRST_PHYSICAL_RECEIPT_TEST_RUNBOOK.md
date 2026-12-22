# First physical Node 1 receipt test

Status **NOT RUN**. This is a one-attempt non-writing authentication test for a later approved window. The prior Phase 4/5 GPRS/TLS and HTTP 401 milestones remain valid and do not need repeating.

## Entry evidence

- Owner authorization names the real host, public route window, custody roles, test-only key and firmware upload. The real Linux acceptance and endpoint checklist have passed. The public route is only the approved TCP relay to the read-only origin.
- Inspect the exact approved snapshot and current generation. Confirm node001 / string "1" / numeric 1 and signed active key/version. Confirm this is a distinct credential from Node 3. No snapshot administrator, writer, recovery dispatcher, fault/energy worker or independent recovery actor can change the receipt snapshot in the window.
- Isolate the run from any other signed requests. Capture a private UTC interval, file identity/hash, read-only registry/request/nonce table counts or logical digest, and absence of sidecar/logical writes. Capture service/process/module status and network confinement. No Firebase project or runtime credential is needed. Prove the absence of writer/dispatcher and Firebase egress from the test scope. Do not query production just to assert its records were unchanged.
- Confirm the approved isolated build, board custody, protected device credential and co-verified CA/endpoint. The first request uses a fresh unknown operation ID and an admissible telemetry-shaped diagnostic fixture body, without sensor capture or telemetry routing. Let the Phase 7 request carry its required nonce as authentication input. No nonce or operation is admitted to server state.

## One controlled attempt

1. Record prior modem state and ownership according to the reviewed Phase 8 bring-up/cleanup logic. Use the known Node 1 ESP32 and SIM800L, UART2 RX GPIO16/TX GPIO17 at 9600 8N1 and Serial Monitor 115200. Follow the approved setup and power-cycle procedure only for this isolated board. If settings or ownership differ from preflight, stop and document.
2. After separately authorized upload of the reviewed new isolated build, allow the one-shot gate. Retain the existing bounded operator input flow. Send `POWER_CYCLED` only after the intended diagnostic power cycle, then fresh trusted `UTC <10 decimal Unix seconds>`. Resolve the actual approved DNS name immediately before sending `IPV4 <fresh public IPv4>` within the existing prompt windows. Do not print or retain the IP in shared evidence.
3. Allow one owned GPRS context, one plain TCP connection on port 443, and one ESP32-managed TLS 1.2 handshake. Record chain/hostname validation and timing without exposing private details. The board uses the numeric address to route TCP and the approved hostname for SNI, certificate verification and HTTP Host.
4. Allow one canonical signed `POST /v1/device/telemetry` receipt request using the existing HMAC audience/format and trusted registry sid 1. Use no retry or fallback to public fixture keys, generic HTTP, lower security, modem SSL or any Firebase destination.
5. Require the complete bounded matching response of HTTP **404** with `receipt_not_found`. Privately verify the matching response operation ID without logging it. During the isolated time window require the independent safe server decision `authenticated_receipt_not_found` plus status 404. Verify server binding evidence and client chain/hostname status. An unsigned route 404 or mismatched response cannot count.
6. Drain and close the approved test service/edge per operator procedure. Verify unchanged snapshot bytes, logical registry/request/nonce state and no recovery, outbox, telemetry or heartbeat effects. No independent writer may have run. The response is a receipt miss and marks no committed operation.

## Cleanup and evidence criteria

Use the reviewed `Diagnostic::cleanup()` ownership behavior. Confirm TCP closed, owned GPRS context returned to IP INITIAL where applicable, original modem settings and packet attachment policy restored, and overall cleanup VERIFIED. The Phase 8 TLS library stop does not independently attest peer close_notify. Record the evidence precisely rather than infer a graceful peer closure. Do not reset or displace unrelated sessions to manufacture a pass.

| Evidence for one successful milestone | Required result |
|---|---|
| Physical TCP/TLS | Operator evidence of owned route, TLS 1.2, approved chain and hostname/SNI, expected Host. |
| HMAC and identity | 404 with matching `receipt_not_found`, corresponding safe server authentication decision, and approved node001/sid1 binding. |
| Server accounting | Snapshot hash and logical comparisons unchanged, no new nonce/operation, no dispatch, telemetry, heartbeat or unrelated recovery. |
| Cleanup | Verified owned modem resource closure and restoration, drained origin and closed temporary test route. |

Abort on trust or time failures, missing server event, wrong key/binding response, ambiguity, unchanged-state verification failure or uncertain modem cleanup. Do not retry automatically, create another operation, overwrite pending evidence or weaken safeguards. Record a redacted classification and times. Invalidate approval/revoke the test key according to the approved end-of-window procedure, then restore the board only under the reviewed custody plan.

After success, record only this authentication milestone. Future telemetry writes require separate approval, a corrected writing startup path, secure Firebase token transport, an authorized staging project and actual deployed Rules/IAM verification.
