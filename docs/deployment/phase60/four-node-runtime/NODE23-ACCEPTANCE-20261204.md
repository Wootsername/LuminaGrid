# Nodes 2 and 3 production acceptance — December 4, 2026

**Acceptance is blocked at receipt #194.** The Management API is available in standalone mode. The telemetry origin is in settled staging with no active telemetry admission or workers. Firebase Hosting promotion and Git branch reconciliation are gated on successful live acceptance.

| Gate | Result | Evidence |
| --- | --- | --- |
| Management API | Public route verified | Standalone process bound to loopback port 8787. Cloudflare returned HTTP 200 on health, HTTP 401 on a protected route without a token, and HTTP 204 on the authorization preflight from the permanent Firebase Hosting origin. A signed-in browser request remains unverified. |
| Single writer | Verified for the observed host in staging | Process inspection found one standalone Management API and one telemetry supervisor/origin pair. No separate offline watcher or fault or energy worker was running. No telemetry worker was active in staging. |
| Telemetry route | Staging verified | The existing device route returned HTTP 403 with `staging_telemetry_disabled` through Cloudflare. |
| Ledger and replay | Integrity passed, one unresolved receipt | Live and backup SQLite both returned `integrity_check=ok`. #194 is the only unresolved receipt and has exactly one associated nonce. |
| Receipt #194 transport | Passed in the previous run | SID 2 received HTTP 200 at 02:33 Manila. Independent Firebase readback matched the full ledger row for `r_1589704_a9853207` and its heartbeat. |
| Receipt #194 worker | Blocked by changed state | The saved plan requires nine recipients for fault event `2\|41`. The five actual recipients exactly match the current role policy, and all five notification rows match the journal. The resolved fault row matches. Node 2 subsequently advanced to `2\|42` and is Offline. The energy cursor still precedes the receipt. The gap admits zero energy intervals. |
| Physical scope | Safe staging verified | Read-only serial `STATUS` identified Node 2 on COM8 and Node 3 on COM18. Both reported GPRS and SMS disarmed. No serial command was sent to Nodes 1 or 4. Concurrent live telemetry remains unverified. |
| Rules and permanent site | Partial verification | Production rules matched the frozen digest. The current permanent site returned HTTP 200. Hosting promotion and signed-in production post-deployment checks remain pending. |
| Git | Reconciliation pending | The existing dirty worktree was preserved. The local team branch was 14 ahead and one behind its local remote-tracking ref. No branch or remote was changed. |

## Source correction

The receipt planner now calls the fault worker's recipient selector. It uses the existing rule for active Super Administrators, Maintenance Electricians, and legacy users without a role. The standalone API launcher starts the Management API without starting the offline watcher. The multi-node launcher menu and presentation guide describe that mode.

The 83 Management API and fault-worker tests passed. Six runtime gate tests passed, including the recipient policy regression. The isolated staging test encountered the existing staging listener on port 8443. The four-node emulator did not start. No physical verification credit was taken for automated tests.

## Recovery boundary

Preserve the original receipt, saved plan, nonce, reading, heartbeat, event 41, event 42, and all notification IDs. The existing reconciler requires its saved plan and current Firebase proof to agree. The five-versus-nine recipient mismatch and later fault event trip that gate. No reconciler, cursor update, receipt completion, or new telemetry admission was executed.

A revised worker-only recovery needs explicit approval for handling the historical notification mismatch. It must validate the actual authorized recipients and historical fault outcome against stable evidence, preserve the newer fault state, and verify the SID 2 cursor independently before completing the receipt. A bounded manual `TELEM_ONCE` window can be evaluated after a zero-unresolved result. The ordinary GPRS arming command writes a device flag to NVS.

The transaction-consistent backup is in the protected LuminaGrid ledger backup directory as `receipt-194-inspection-2026-12-03T19-05-27-317Z.sqlite`. SHA-256 is `2afa66cf8a098afeec5ff2af6b932d0c377f1fb87f041f98d8ff59bf5eea9b33`. Source backups from before the change are in `%TEMP%\luminagrid-api-mode-9fdacaef-6683-4aa8-a18e-333e82054b9c`. The running telemetry process remains in staging with its original configuration and code instance.
