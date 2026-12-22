# SID 3/4 production qualification result

Approval `FOUR-NODE-LIVE-20261130-NODE34-01`. Run `four-node-node34-20261130-01`. Manila date November 30, 2026.

**Overall FAIL against the four-packet criterion.** Two commands were dispatched, one per node in Wave 1. One receipt was committed and qualified server-side. No Wave 2 command or retry was sent.

| Gate | Result |
| --- | --- |
| Identity, calibration, physical status | PASS. COM8 identified Node 3, and `STATUS` and `RELOAD_CFG` matched the authorized `5.1937 / 815.00 / 38.495` reference. COM9 identified Node 4 with `5.3462 / 708.82 / 72.136` unchanged on reload. Both produced three `NIGHT - NORMAL` samples, with GPRS and SMS disarmed. |
| Fresh baseline and replay | PASS. Firebase baseline captured at 01:08:37. Historical snapshot covered 107/107 request/nonce pairs across the three approved sources. The launcher checked current credentials and rules before opening the origin. |
| Admission scope and limits | PASS. Only SIDs 3/4 were active. One command per SID was dispatched at 01:08:46.7. The configured bounds were two commands per SID, four total, 180 seconds admission, and 30 seconds drain. |
| Node 4 transport and receipt | Device response FAIL. The device reported TLS verified and `HTTP_READ_TIMEOUT`, with no verified receipt on serial. Server-side receipt PASS. The reported request ID `08ea6029fc2cf7005dd8a2c783ac60e0` matches the confirmed receipt for reading `r_689545_21de7ba7` at 01:08:56 Manila. |
| Node 3 transport and receipt | No server admission or Firebase change. The serial capture stopped at the Wave 1 cutoff before a final Node 3 result was recorded. The Node 3 outcome cannot be diagnosed from this evidence alone. |
| Firebase and fault processing | Read-only reconciliation matched the SID 4 reading and atomic heartbeat to the receipt. The worker was `DONE`, fault journal `4\|2` was applied, and P-004 became `Active` in Firebase. No fault records, notifications, or counters changed. |
| Energy | SID 4 cursor advanced to the committed reading. Its worker proof reported no interval, and monthly energy was unchanged. No second sample was admitted to establish the intended positive interval for either node. |
| Hosted dashboard | Operator verified P-004 ACTIVE, ONLINE, Light ON, 1.44 A, 12 V displayed, 16.5 W, LDR Night, with update and heartbeat at 01:08 Manila. P-003 stayed OFFLINE with no displayed telemetry or heartbeat. |
| Shutdown and reconciliation | PASS. Unified emergency STOP closed production admission after the serial failure. Staging returned HTTP 403. Unified release completed with workers stopped, no telemetry reservation, zero unresolved receipts, origin lock absent, and port 8443 free. |
| Preservation | PASS on compared fields. SID reading counts changed from `1313 / 529 / 1 / 1` to `1313 / 529 / 1 / 2`. SID 1/2/3 compared branches and excluded SID 5 matched. Deployed rules, mappings, all four historical SID 2 records, and the three frozen ledger main/WAL digests were preserved. |

The protected run folder holds the before/after baselines, the final status and supervisor logs, the bounded approval record, and the run ledger. The physical preflight captures are `prelive-node3-20261130-010703.log` and `prelive-node4-20261130-010709.log`. The earlier Node 3 cellular recovery PASS and current measurement limitation remain in the readiness record.

Unified launcher promotion and all-four live operation remain pending. Preserve this receipt and do not retry the confirmed Node 4 request. Review the existing response path evidence before proposing a further live run.

The [communication audit and proposed recovery](NODE34-PRODUCTION-20261130-01-COMMUNICATION-AUDIT.md) records the timing evidence and diagnostic corrections. The original overall FAIL stands.
