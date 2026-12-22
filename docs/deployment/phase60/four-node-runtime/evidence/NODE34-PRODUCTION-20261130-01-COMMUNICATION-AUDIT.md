# SID 3/4 production communication audit

## What the existing evidence establishes

| Manila time | Observation |
| --- | --- |
| 01:08:46.696 / 01:08:46.700 | The runner dispatched one manual command to SID 3 and one to SID 4. |
| 01:08:56 | Node 4's reading timestamp and final Firebase heartbeat. This timestamp is from the device, so it is not an origin arrival or response timestamp. |
| Between supervisor observations around 01:08:56 and 01:09:02 | The origin recorded one admission and then one qualified receipt. The connectivity timestamps shown in those summaries bound the observed sequence approximately. They are not commit timestamps. |
| 01:09:22.408 | SQLite recorded the emergency cutoff after the Node 4 serial failure. The origin settled with one receipt, worker DONE and zero unresolved. |

Node 4's `HTTP_READ_TIMEOUT` carried request ID `08ea6029fc2cf7005dd8a2c783ac60e0` and reading `r_689545_21de7ba7`. Both exactly match the committed origin record. The worker applied fault journal `4|2`, made P-004 Active, and advanced the energy cursor without creating an interval. The operator confirmed the fresh P-004 reading on the authenticated hosted dashboard. P-003 stayed offline. This supports a response-side failure for Node 4. The serial summary did not preserve the HTTP stage byte count, so it cannot distinguish zero bytes from an incomplete response.

The gateway constructs a success receipt after the Firebase PATCH and local confirmation. The HTTP handler sends the result after the gateway returns. Worker qualification runs separately, so it is not awaited before returning the receipt. The production ledger and status log establish successful request processing before the emergency cutoff, but the run kept no gateway response result, socket finish or close event, or Cloudflare Ray ID. The running tunnel had no request logfile flag and no matching local access log was found. Whether the origin emitted a success response before the modem timeout, whether the edge forwarded it, and its exact timing remain unverified. No Cloudflare edge request log was available for this run.

Node 4's earlier staging requests each have a recorded Cloudflare Ray ID, completed HTTP 200 and origin response finish. Request arrival to origin finish took **6 ms** and **4 ms**. Node 3's successful recovery probes measured **1.249 s** and **0.966 s** for the device HTTP stage, a different timing boundary. Staging does not wait for a Firebase PATCH. Production adds the authenticated heartbeat read, atomic PATCH and local confirmation. Without production request-level timings, the added latency and its contribution to the timeout cannot be quantified.

Both commands overlapped on the devices. The gateway admits per device, and no SID 3 admission or receipt exists. The shared worker never handled a SID 3 receipt and has no direct place on its HTTP response path. The evidence does not establish that both requests reached the origin concurrently or that Firebase or worker contention held up Node 3. The emergency cutoff would reject a late arrival, but no record establishes whether Node 3 reached the origin before or after it.

## Corrected evidence capture

The reproducible runner defect is that a failed result threw out of the wave loop and the original `finally` immediately disposed both serial ports before shutdown. It also discarded intermediate modem stage lines while searching for the final result. The corrected runner uses separate SID buffers, writes redacted stage and terminal records with host UTC, closes admission through unified STOP at the same failure boundary, and holds serial ports open for a bounded passive capture after cutoff. A missing terminal line is recorded explicitly. Passive collection does not extend admission or worker drain. The existing run ID remains consumed.

The Windows production origin now writes a restricted per-run ingress log through the existing audit filter. It records request arrival and Ray ID when present, authentication, admission, confirmation, handler result, response finish or premature close, worker outcome and cutoff. Node's response finish indicates origin handoff to the operating system. Edge-to-modem delivery still needs the device receipt or correlated edge evidence. The audit retains no request body, HMAC, signature, nonce or token. An audit write failure closes admission through the controller health gate. Qualified firmware, rules, replay and write semantics are unchanged. No reproducible transport defect was established, so no protocol or timeout adjustment is justified.

Offline verification passed both existing four-node gate tests, including traced loopback 403 response lifecycle and log redaction. PowerShell syntax and a synthetic post-cutoff test passed. The synthetic test retained the stage and terminal event for SID 3 after SID 4's result. No new hardware or production probe was run.

## Shortest proposed recovery, separate approval required

Use a fresh run ID and explicit approval for at most two new manual commands total, one per SID, with **sequential sends** under the unified runtime. Keep the 180-second admission and 30-second drain ceilings, GPRS/SMS disarmed, and existing replay checks. Prefer SID 3 first, because it has no production receipt. Advance to a fresh SID 4 request only after the SID 3 device receipt, origin response trace, Firebase reading/heartbeat and worker proof all match, and there is adequate time inside the same admission window. Leave the previously committed SID 4 request and the historical run intact. If a device result and server receipt disagree, close admission, retain both traces, and reconcile without retrying. Preserve the comparison to Nodes 1 and 2.

This sequence removes overlap as an experimental variable without asserting it caused the failure. It verifies production communication and dashboard freshness. It does not change the original four-packet FAIL or qualify the two-sample energy criterion. Decide whether further live work is necessary after inspecting the traces. Unified launcher promotion remains pending.
