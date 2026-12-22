# LuminaGrid Phase 20E hardware inventory and localhost HTTPS preflight

**Path B applies. NODE 1 HARDWARE UPLOAD: BLOCKED.** New expenditure was PHP 0.

## Hardware inventory

- **OWNER CONFIRMED.** The latest photograph shows the same physical Node 1 previously identified on COM8. The photograph supplies no evidence of a separate board. A sufficiently matching spare remains **NOT VERIFIED**.
- **Prior evidence retained.** Node 1 is an ESP32-D0WD-V3 revision 3.1 with 4,194,304 bytes of SPI flash. The two Phase 20B captures matched in the same session, and the owner observed normal application boot afterward. All three private captures are retained. This phase checked their file lengths using metadata only.
- **INFERRED.** The captured selectors and validated application support `ota_0`. The live running slot, physical firmware restoration, settings retention after a trial, ESP32 TLS heap and stack margins, and a physical authenticated receipt remain **NOT VERIFIED**.

[Hardware inventory](PHASE20_INVENTORY_REPORT.md) · [Phase 20D recovery and hardware-write gates](PHASE20D_READINESS_REPORT.md)

## Local results

| Check | Result | Evidence |
| --- | --- | --- |
| Windows loopback HTTPS with the existing native BearSSL fixture, using Node.js 24.22.3 for the origin tests | **18 passed, 0 failed, 0 skipped** | Authenticated receipt misses over RSA and ECDSA chains. The suite rejected wrong CA, SNI, hostname, HMAC, identity, and replay, and covered ambiguous responses, grant expiry and listener shutdown. [TLS fixture runner](../../../backend/ingestion-phase18/validation/test_local.py) · [Origin tests](../../../backend/ingestion-phase18/test/origin.test.cjs) |
| Windows IPv4 loopback through a raw TCP relay to an Ubuntu WSL origin | **Passed, exit 0** | A Windows client verified TLS 1.2, including the synthetic CA and hostname. One Phase 7 HMAC request bound to `node001` / sid `"1"` returned HTTP 404 `receipt_not_found` with the matching request ID. The origin emitted exactly one `authenticated_receipt_not_found` event. The origin and relay closed, and the separate pre-arm SIGTERM shutdown check passed. [Probe](../../../backend/ingestion-phase18/validation/test_wsl.py) · [Relay and WSL origin driver](../../../backend/ingestion-phase18/validation/wsl_lab.cjs) |
| Grant timing model on Node.js 24.22.3 | **11 passed, 0 failed, 0 skipped** | Covered delayed modem/TLS readiness, expired input and grant windows, slow handoff, loss of response and the no-retry outcome. [Timing test](../../../backend/ingestion-phase19/validation/timing.test.cjs) |

The local HTTPS runs used temporary synthetic certificates and credentials. The signed POST reached the isolated receipt evaluator and its in-memory miss store. The origin did not admit the nonce or write readings, heartbeat state, receipts, or database records. Test fixtures used temporary listeners on IPv4 loopback. Historical test results and test sources were verified unchanged after each run. [Phase 18 lab origin](../../../backend/ingestion-phase18/src/origin.cjs)

## Remaining gates and next action

1. Continue Path B while physical recovery and settings retention remain unverified. Keep the Phase 20D byte-level recovery and write gates in effect. A separately approved synthetic rehearsal may be considered if the owner identifies a sufficiently matching already-owned spare. [Phase 20D decision](PHASE20D_READINESS_REPORT.md)
2. The owner previously confirmed the Tailscale Personal Free plan. The assigned hostname, port availability, actual certificate chain and key custody, and Windows-to-WSL forwarding with that profile remain open. The next backend step is a separately authorized, disarmed localhost TLS check with the approved hostname and real chain. Require exact SNI, certificate hostname and HTTP Host matching. Keep Funnel disabled for that check. [Phase 20D endpoint and hosting gates](PHASE20D_READINESS_REPORT.md)
3. Public routing, cellular reachability, physical TLS, the RAM-only credential handoff and a physical HMAC receipt remain **NOT VERIFIED**. Any later certificate issuance, temporary device credential, public route or hardware operation requires its own owner approval. [Physical test checklist](../phase19/ONE_TEST_CHECKLIST.md)

## File and environment scope

Updated the hardware inventory and added this report. Existing firmware, backend source, Phase 18–20D evidence, and private backups were preserved. This preflight used the installed software and local fixtures. It did not access COM8, touch the board, activate Tailscale Funnel, obtain publicly trusted certificates, issue live device credentials, or contact Firebase.
