# Architecture review test evidence

Date: 2026-11-18 Asia/Manila. All new experiments are confined to localhost demo-luminagrid-storage-review on the local RTDB emulator. Original regression suites use their existing localhost demo namespaces. No real credential, production Firebase request, Rules deployment, hardware upload or migration occurred.

## Commands and final counts

From repository root:

~~~
python docs/security/storage-decision/validation/run_validation.py
python docs/security/storage-decision/validation/prepare_report_data.py
python docs/security/storage-decision/validation/preservation.py
~~~

The runner substitutes fresh disposable certificates in TEST-PROCESS MEMORY only. Original source, fixture JSON, old outputs and Arduino files remain unchanged. It requires already installed Phase7 dev dependencies/emulator cache, Java21, Node, Python, Git OpenSSL and the existing Phase8 native executable. It does not install packages or compile firmware.

| Suite | Pass | Fail | Skip |
|---|---:|---:|---:|
|Phase7 protocol/durability|59|0|0|
|Phase7 HTTPS|9|0|0|
|Phase7 actual emulator integration|15|0|0|
|Phase8 policy|6|0|0|
|Phase8 end-to-end|26|0|0|
|Phase8 native executable checks|47|0|0|
|Phase10 receipt-only TLS/bootstrap|63|0|0|
|New storage experiments|28|0|0|
|TOTAL|253|0|0|

All final exit codes0. The225 original checks were rerun successfully in this review; the28 new experiments were rerun after correcting their harness. --experiments-only reuses those same-review passing regression records and reruns only the new suite. Raw sanitized transcripts and final summary are validation/*-output.txt and test-results.json. Phase9's earlier36 readiness checks/198 combined result remain preserved historical evidence; they are not added again to this total.

An initial new-harness syntax error prevented its tests starting; after correction27/28 passed, with one assertion using a recovery clock before the existing SQLite next_at backoff. Correcting that simulated clock produced28/28. initial/intermediate-run-results.json and their experiment outputs retain that history. No original implementation/test or Rules was modified to obtain a pass.

## What the28 new experiments show

| Area | Direct evidence |
|---|---|
|Conditional writes|Stale ETag PUT returns412 without overwriting the winning value. Conditional PATCH returns400 with no mutation.|
|SDK transactions|Eight independent clients' increments all commit with final count8; the last run invoked the callback57times, illustrating retry/null-cache handling. Counts vary by scheduling.|
|Unsafe fanout|Two blind atomic batches can both admit operations using the same nonce. A PASS here confirms a defect in that intentionally unsafe design.|
|Guarded fanout|Linked nonce/operation/reading-owner creation succeeds together; missing backlink rejects everything; same-nonce concurrency admits exactly one; duplicate-create denial needs receipt readback.|
|CAS admission|Eight matching submissions produce one operation/nonce; independent concurrent requests both survive; nonce reuse, reading collision and altered operation body fail.|
|Authentication/binding|Invalid HMAC and Node1/Node3 cross-sid payloads fail; revoked/stale versions fail; scoped service cannot mutate registry, cross sid, read database root or write protected data.|
|Interrupted admission|Throw before sending PUT leaves no intent; discard acknowledgment after successful admission still leaves a discoverable single operation.|
|Recovery/acknowledgment|Partial reading-only effects recover after lease expiry; lost completion acknowledgment leaves one COMPLETE receipt; two dispatchers leave one reading.|
|Actual process interruption|A real child process is terminated after reading and after heartbeat; replacement recovery verifies existing effects and completes once.|
|Heartbeat|Older telemetry and receipt retries do not regress last_seen or substitute delivery time.|
|Revocation|Pending work is blocked; current cloud Rules can reject a stale new projection after cloud revocation; revocation after reading does not undo that reading.|
|Original SQLite boundaries|Existing Engine durably leaves PENDING when Firebase is unavailable. Local SQLite revocation during an in-flight remote PUT can leave one remote row, no heartbeat and later REVOKED state. This is a known limit, not a new guarantee.|
|Growth|Reduced aggregate134bytes initially,4950bytes after eight completed operations, approximately602 additional bytes/operation; not production sizing.|

validation/experiment-observations.json records observed status codes, callback count and byte counts without request IDs, tokens, keys or bodies. Request statistics cover the instrumented parent REST model, not every SDK/child message and not billable TLS/cloud bytes.

## Scope limits

The baseline CAS/outbox model and optimized guarded-admission experiment are SEPARATE proofs of selected invariants. Their minimal Rules are not a complete candidate for deployment: full state transitions, queue limits, revocation/version fencing across every path, retention, token transport and worker coexistence require design/implementation/review.

Experiments use public unsigned emulator tokens, including mock REST auth query parameters. This is explicitly NOT a fix for the real ID-token-in-URL blocker. No real Firebase secret or identity was issued.

Local termination tests are process-crash experiments, not power-cut, Linux volume durability, cross-region availability, cloud IAM/token validity, cloud billing or actual modem latency tests. All those are NOT VERIFIED. The installed Node24.14.0/SQLite3.51.2 was not upgraded; staging remains blocked pending reviewed fixed runtime despite passing disposable tests.

## Preservation

The baseline covers1347 existing files across the repository and all12 LuminaGrid Arduino directories found on this workstation, excluding .git/node_modules/__pycache__. preservation-report.json and CHANGED_FILES.md provide final comparison/new-file evidence. Preservation is a hash statement over those paths, not a claim to have inspected live cloud resources or installed dependency integrity.
