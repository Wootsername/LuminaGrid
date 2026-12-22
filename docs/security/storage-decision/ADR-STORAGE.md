# ADR-STORAGE: retain SQLite plus Firebase for the four-node pilot

Date: 2026-11-18 Asia/Manila.
Status: RECOMMENDED FOR OWNER REVIEW. No migration or infrastructure change implemented.
Decision: **A. Retain SQLite plus Firebase, subject to the runtime, durability and credential-transport gates below.**

This is the simpler sufficiently secure completion path for the CURRENT LuminaGrid pilot. Firebase remains the dashboard/worker application database; SQLite stays a private server-side record of device binding, replay history, durable delivery intent and receipts. The ESP32 and project owner do not need to manage SQL tables during ordinary use.

Firebase RTDB CAN safely hold those records. The emulator demonstrates both conditional transaction admission and conditional Rules-backed fanout. It does not demonstrate a complete, production-ready replacement. Removing SQLite would reduce one storage technology, while requiring a new security/state-machine implementation, revised Rules/credentials, recovery hosting and a stateful cutover. That is currently more developer work and risk than finishing the validated system.

A is conditional, not permission to deploy the existing runtime unmodified. If the owner cannot maintain a persistent single host/backups, B should be explicitly reopened; ephemeral SQLite is not an acceptable compromise. B can eventually be cheaper and reduce host operations.

## 1. Evidence and scope

Reviewed existing Phase7 protocol/ledger/engine/adapter, Phase8 policy, Phase9 security/hosting/token documents, Phase10 capability-restricted bootstrap and relevant fault/energy code. validation/source-review-index.json records27 reviewed source/document hashes and functions/sections.

New experiments and reports exist ONLY under docs/security/storage-decision/. All1347 baseline files and all12 LuminaGrid Arduino directories are protected by a before/after hash check; final exact evidence is CHANGED_FILES.md and validation/preservation-report.json. No existing source/configuration/Rules was changed.

No real credential, cloud deployment/purchase, live Firebase operation, firmware build/upload or hardware experiment occurred. Staging remains NOT CONFIGURED; deployed Rules/IAM, genuine tokens, billing and actual cloud recovery are NOT VERIFIED.

Existing milestones remain intact:

| Phase | Preserved result |
|---|---|
|4-5|Operator-demonstrated SIM800L GPRS and ESP32-managed chain/hostname-verified TLS; Firebase HTTP401 response and cleanup. A401 is denied application authorization, not a successful authenticated Firebase write.|
|6|Device-authentication/security architecture and candidate policy review.|
|7|Versioned HMAC protocol, server registry, durable replay/outbox, ETag projections and local failure/recovery tests.|
|8|Isolated ESP32 signing/journal/receipt transport prototype and prior compile evidence; physical HMAC/journal operation remains unverified.|
|9|Staging inventory/hosting/token/provisioning plans; no approved cloud environment.|
|10|Disabled-by-default capability-restricted read-only receipt bootstrap, strict localhost TLS and independent no-write tests.|

Physical Node1 remains owner-declared node001 / string sid"1" / numeric1. Reused production node003/"3"/3 stays unchanged. Synthetic Node3 tests do not prove a second physical board exists.

## 2. Current SQLite guarantees and their actual limits

All source references below are relative to the repository.

| Concern | Existing implementation | Guarantee / limit |
|---|---|---|
|Provisioning/binding|backend/ingestion-phase7/src/ledger.cjs::Ledger.provision; devices table|Unique device_id and sid, logical node, key ID/version/active metadata. Key bytes stay in an injected provider. Trusted admin must provision correct physical identity.|
|Revocation/rotation|Ledger.revoke / rotate / recover / active|Active/version checked during admission, claim, delivery and completion; rotate/recover require a newer version. Not an atomic cancellation of an already executing remote request.|
|Authentication/schema|src/protocol.cjs::metadata / validMac / parseBody; src/engine.cjs::Engine.authenticate|Exact HMAC canonicalization and eight-field schema. Trusted server registry selects sid; body sid cannot authorize another node.|
|Replay/admission|Ledger.tx / accept|BEGIN IMMEDIATE atomically checks authorization, nonce uniqueness, request-ID/digest consistency, reading ownership, freshness and64 outstanding requests/device; inserts nonce and PENDING operation together.|
|Duplicate reading|requests UNIQUE(sid,reading_id), PRIMARY KEY(device_id,request_id); firebase-adapter.cjs::ensureReading|Local conflicting operations cannot reserve the same reading; remote conditional-create or exact canonical readback prevents adapter overwrite/duplicate append. Does not protect against separately privileged external mutation.|
|Outbox/receipt|requests state/body/digest/owner/lease_until/attempts/next_at; Engine.status|PENDING/INFLIGHT survive restart; COMPLETE means both remote effects were confirmed before local receipt commit.202 is pending;503 is ambiguous, never proof of absence.|
|Claim/recovery|Ledger.claim / retry / pending; Engine.deliver / recoverPending|Atomic owner lease,120s expiry, bounded backoff and serial recovery. Interrupted effects are rechecked idempotently. Trusted host clock and durable state are required.|
|Heartbeat|firebase-adapter.cjs::ensureHeartbeat; Engine.deliver|ETag compare-and-set maximum of measurement UTC using numeric utc parsing, not delivery time. Retries/older rows cannot renew liveness through this adapter.|
|Node1/Node3|Engine.authenticate; Ledger.accept / active; protocol body checks|Distinct fixture credentials bind to sid1 and sid3; cross-sid attempts reject before admission. A stolen shared Firebase service credential has wider scope than a stolen device key.|
|Receipt-only isolation|backend/ingestion-phase10/src/bootstrap.cjs::startReceiptOnly; read-only-ledger.cjs::openReadOnlyLedger / readAuthorizer|Existing ledger read-only/query-only; no admission/dispatcher/Firebase credential/worker/provisioning capability. A mutable mode property cannot create missing authority.|

WAL/FULL and transactions protect local logical state only if the persistent local filesystem/runtime are sound. The old Ledger constructor creates schema if needed, so it is not an approved missing-volume-safe hosted launcher. Phase10 deliberately avoids that constructor. The future WRITER launcher still needs a separate existing-ledger/bootstrap review.

This is an idempotent recoverable outbox, NOT one distributed transaction. A crash may leave:
1. A durable PENDING operation with no Firebase row.
2. A reading without heartbeat.
3. Both effects without a local COMPLETE receipt.
4. COMPLETE with an acknowledgment lost over cellular.

Recovery checks matching values, advances heartbeat only if newer, then completes the same operation. A COMPLETED receipt is historical delivery evidence; it does not guarantee Firebase was never subsequently altered/deleted by another authorized principal.

The new original-engine experiment confirms local revocation during a remote PUT can still leave a reading. A later recovery marks the operation REVOKED, while the committed row remains. This matches the documented Phase7 limitation. Incident response must stop/drain/reconcile; do not promise global instantaneous cancellation or delete data automatically.

## 3. Firebase mechanisms: what they do and do not solve

SDK transactions condition a change on current data and retry the callback on conflict. REST GET with X-Firebase-ETag followed by matching conditional PUT gives an explicit CAS boundary;412 requires bounded application retry. Atomic multi-location update makes its submitted changes all-or-nothing. None of these facts alone proves nonce uniqueness, immutable operation identity or durable recovery.

Conditional PATCH with if-match is unsupported; the local emulator returned400 without mutation. A broad multi-location PATCH is not a transaction merely because an ETag header was attached. [REST conditional method matrix](https://firebase.google.com/docs/reference/rest/database), [transaction retry behavior](https://firebase.google.com/docs/database/web/read-and-write).

The experiments show two important results together:
- An unconditional atomic nonce+operation+reading-index fanout allowed the same nonce under two operations.
- Create-only leaf Rules with validated mutual backlinks rejected the conflicting batch atomically, admitting one complete operation with no orphan index.

Therefore B is technically feasible; dismissing it as incapable of durable replay protection would be incorrect. It still needs a complete authenticated state-machine policy and recovery protocol. See [FIREBASE_ALTERNATIVE.md](FIREBASE_ALTERNATIVE.md) for schema, atomic admission choices, lease/finalization ordering, revocation fences and efficient guarded fanout.

A single transaction at the database root could include registry, telemetry, heartbeat and receipt, but would require broad root read/write authority and contend with existing app/worker changes. Moving canonical telemetry under a private per-node subtree instead breaks existing worker/dashboard path compatibility unless recoverable public projections are retained. Both approaches have explicit tradeoffs.

## 4. A viable Firebase-only alternative

B retains the HTTPS HMAC gateway and protected secret provider. Firebase stores immutable registry bindings/version/revocation, nonce ownership, operation body/digest, unique reading owners, pending/lease state and committed receipts. No HMAC bytes belong in database-readable registry data.

The simplest proof uses a per-node common-ancestor transaction to atomically admit intent and indexes, then claims/projects/marks COMPLETE. The more scalable candidate uses a Rules-guarded conditional multi-location admission plus bounded queue-control state and per-operation lease/finalization CAS. The reduced experiment's full-history CAS is NOT the recommended production B shape.

During dispatch, compare/create the existing eight-field telemetry; transactionally preserve the maximum measurement heartbeat; confirm COMPLETE only after verified effects. A lost admission or completion response requires same-operation readback. A real child process killed after reading/heartbeat recovered from RTDB state in the experiments.

For an all-in-one final atomic fanout, the Rules must jointly enforce current active/version/lease, exact immutable reading or exact-existing-value behavior, monotonic heartbeat and coherent committed receipt. Merely reading values beforehand and PATCHing them later is insufficient. A complete optimized final fanout is NOT VERIFIED here.

An SDK's local pending cache is not server durability. B cannot authoritatively accept a new operation or report receipt absence while Firebase is unreachable; return ambiguous503 and keep the ESP32 journal. A can durably queue locally while its Firebase adapter is down if the gateway/provider/disk remain healthy. Neither architecture accepts anything while the ESP32 cannot reach its gateway.

## 5. Comparison for this four-node deployment

| Criterion | A: retain SQLite plus Firebase | B: Firebase-backed operation ledger |
|---|---|---|
|Security boundary|Local transactional replay constraints; Phase10 receipt process has no cloud credential; requires OS/file/backup security.|Can enforce current cloud revocation at projection time; needs private ledger Rules, trusted gateway, restricted service identities and complete state validation.|
|Unstable cellular ACKs|Validated same-operation journal/receipts/idempotent outbox; missing ACK never means failed write.|Can preserve identical wire semantics and recover server state; optimized full replacement remains to be implemented/reviewed.|
|Backend-to-Firebase outage|Can retain accepted PENDING locally and resume later.|Cannot claim durable new admission without confirmed Firebase commit; SDK RAM does not replace durability.|
|Operational work|Persistent single host, runtime patching, mount/lock/backup/restore/certificate supervision.|Can remove local DB operations, but gateway, protected keys/Auth, durable trigger/scheduler recovery, Rules/IAM and backups remain.|
|Developer maintenance|Existing tested engine/ledger; finish bootstrap, runtime, auth transport and retention.|New adapter/state machine/Rules, lease fencing, efficient indexes, migration and cutover/rollback support.|
|Monthly cost|Example$14.40 host+weekly images before other costs; Firebase telemetry plus local ledger disk.|Potentially lower fixed serverless compute; additional RTDB ledger/download/backup cost. Retaining the VM saves no host fee.|
|Cloud credentials|Receipt-only needs none. Writing needs a Rules-constrained Firebase identity, separate from HMAC/provider admin.|Every authoritative admission/receipt query depends on a cloud identity; same no-Admin/no-token-URL requirements apply.|
|Concurrency|SQLite serializes local admissions on one host; bounded dispatch, unique constraints, remote CAS.|Transactions/conditional Rules can serialize conflicts across hosts; contention, retries and current-version checks must be designed.|
|Fault/energy compatibility|Existing sensor_reading and streetlight/last_seen projections already match worker inputs.|Can retain those exact paths, but private ledger coexistence/root worker transactions need review; alternate layouts require worker changes.|
|Migration effort|No replay-ledger migration. Existing pending/nonce/receipt history stays authoritative.|Must transfer all bindings/revocations/nonces/operations/reading ownership/receipts, reconcile pending effects and prevent two admissions authorities.|
|Revocation limit|Cannot atomically fence an already in-flight remote PUT using only local metadata.|Rules can fence writes after current cloud revocation; cannot undo writes committed before revocation.|
|Main failure risk|Unpatched SQLite, missing/rolled-back volume, unsafe backups or unreviewed writer bootstrap.|Incomplete Rules/state machine, broad privileged identity, unbounded aggregate transactions or lost recovery scheduling.|

A is simpler to FINISH and maintain against the currently tested code. B can be simpler to OPERATE after a substantial validated replacement, especially if no one can manage a VM. The owner's preference for Firebase is respected by keeping all application/worker data there; an internal ledger is not a second dashboard or manually managed user datastore.

## 6. Costs and worker interaction

A published2GiB VM example is$12/month; weekly images at20% add$2.40. B may avoid that fixed charge with serverless hosting, but compute, durable recovery, secret/token services, backups and existing fault/energy hosting remain. No guaranteed free architecture is claimed. Detailed dated sources, assumptions and calculations are in [COST_AND_CAPACITY.md](COST_AND_CAPACITY.md).

Four nodes at2-second intervals generate5,184,000 records/30days. At a200byte telemetry/1000byte ledger planning allowance, B adds roughly5.184GB of ledger data alongside1.0368GB telemetry; at60seconds the combined example is0.20736GB. These are sizing assumptions, not observed storage/cost or a changed sample rate. Whole-history CAS and existing worker scans can dominate download cost.

backend/energy-worker.js::processNode reads all sensor_reading/{sid}; applySegment and commitInterval maintain energy_monthly and backend_state/energy replay state. backend/fault-worker.js::createFaultWorker contains claimNode and applyEvent database-ROOT transactions; runOnce/readLatestSnapshot also use streetlight/fault/backend_state paths. Adding a B private ledger to that same root expands their read/transaction working set. A broad privileged worker could access it, and every ledger write can create root-transaction contention.

No deployed permissions or leakage are inferred: current cloud IAM/Rules are unverified. The code-level compatibility risk is real. Moving the private ledger to a separate RTDB instance isolates those root transactions but preserves a cross-store outbox boundary. Do not run existing Admin workers against staging or widen client Rules without separate review. The ingestion runtime must never inherit their administrative credentials.

## 7. Two independent security blockers remain

**SQLite runtime:** local Node24.14.0 embeds SQLite3.51.2. Upstream documents a WAL reset race affecting3.7.0-3.51.2 with concurrent writing/checkpointing;3.51.3+ fixes it, with selected older backports. Review/pin a supported Node build with the ACTUAL fixed embedded SQLite, preserve setAuthorizer compatibility and rerun regression/host durability tests. Phase10 currently rejects staging below3.51.3; Phase7's broad writer does not have that staging gate. No upgrade was installed. [SQLite WAL issue](https://www.sqlite.org/wal.html), [Node24.14 SQLite API](https://nodejs.org/download/release/v24.14.0/docs/api/sqlite.html).

**Firebase token transport:** backend/ingestion-phase7/src/firebase-adapter.cjs::call appends auth=<ID token> to REST URLs. This remains incompatible with the project's stricter no-token-in-URL requirement. Moving the ledger into Firebase DOES NOT fix it; it increases the number of credentialed calls.

Follow phase9/TOKEN_ISSUER_AND_REFRESH_DESIGN.md: evaluate a supported ordinary-authenticated SDK transport with WebSocket-only enforcement, no REST/long-poll/token-query fallback, memory-only Auth and instrumented URL/log privacy. Genuine token issuance/refresh/revocation/Rules/IAM need authorized cloud evidence. Do not assume an ordinary Firebase ID token is documented as an OAuth Bearer access token, and do not replace it with privileged Admin/OAuth access. The existing adapter stays unchanged. [Firebase REST auth distinction](https://firebase.google.com/docs/database/rest/auth).

The emulator experiments use public unsigned mock tokens; their REST queries are local research, explicitly NOT a production token-privacy solution. Phase10 receipt-only has no Firebase dependency and is unaffected by this writing blocker.

## 8. Validation and interpretation

Final local total:253 PASS,0 FAIL,0 SKIP:
- Original Phase7 protocol59, HTTPS9, emulator15.
- Original Phase8 policy6, end-to-end26, native47.
- Original Phase10 receipt-only63.
- New storage experiments28.

These were executed in this review. [TEST_EVIDENCE.md](TEST_EVIDENCE.md) records commands, corrected harness failures, exact observations, limits and artifact paths. The lab preserved a known unsafe fanout/revocation behavior as passing characterizations; PASS does not mean that unsafe design is approved.

Real local TLS, RTDB ETags/Rules, SDK concurrency, lost-response simulations and actual child-process kills are covered. Physical SIM800L latency/loss, cloud-issued tokens/IAM/Rules, billing, kernel/filesystem power-loss durability and complete optimized B production behavior are NOT VERIFIED.

## 9. Technical risks and acceptance conditions

1. A remains unsafe to host with the documented unpatched runtime or ephemeral/OneDrive/network ledger. A passing local suite does not waive patch/volume/backup requirements.
2. Neither design provides a distributed exactly-once side effect guarantee across independently committed stores. Maintain durable intent and idempotent recovery, explicit pending/ambiguous statuses and client operation identity.
3. Both need safe nonce/receipt/reading-owner retention and non-rollback key/revocation barriers. Deleting history or restoring an old backup can resurrect authority. No automatic cleanup/migration is authorized.
4. B's minimal experimental Rules deliberately do not establish full schema/state-machine safety, global queue limits or every version/lease fence. Its heartbeat comparison fixture assumes normalized fixed-width millisecond ISO strings; the actual Phase7 parser permits UTC with or without milliseconds. A complete B policy must normalize/validate a consistent representation or use a protected numeric ordering field and test mixed formats before claiming parity.
5. Shared service credentials, privileged existing workers and unverified deployed ancestor Rules/IAM remain separate blast-radius concerns. HMAC device keys belong outside database-readable metadata.
6. Trusted time, per-board key custody, autonomous cellular recovery, journal persistence and four-node physical isolation remain unverified. Storage replacement cannot supply those hardware guarantees.
7. High-rate retention may outgrow either current approach. The local pending scan/receipt table and a B aggregate both need measured capacity/retention; do not claim four nodes makes an unbounded history harmless.
8. The Linux hosting proposal and protected provider driver still require review/implementation. This decision is not a deployment approval.

## 10. Concrete next work after owner review

[IMPLEMENTATION_PLAN.md](IMPLEMENTATION_PLAN.md) specifies staged acceptance:
1. Approve A and operating/cost/sampling responsibilities.
2. Validate patched Node/SQLite and actual durable local host/backup/restore behavior.
3. Finish protected provider/receipt-only hosting; separately authorize ONE non-writing physical Node1 authenticated404 test.
4. Resolve token privacy and genuine cloud identity/Rules/IAM before a separately reviewed WRITING composition.
5. Approve retention/recovery and worker compatibility, then explicitly authorize one measured staging write.
6. Expand to four independently provisioned/tested boards.

If B is later selected, use a separate migration review, quiescent snapshot, complete history translation and one authoritative cutover; never dual-admit or blindly roll back to an older SQLite ledger. No migration has been implemented.

The three immediate actions are to review this decision, select/retest a fixed runtime and durable host plan, and resolve the protected-provider/token-transport prerequisites before physical or writing authorization.
