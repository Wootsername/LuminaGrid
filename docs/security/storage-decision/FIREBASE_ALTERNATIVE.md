# Firebase-backed ledger alternative: design, not migration

Status: investigated, emulator-demonstrated in limited forms, NOT APPROVED FOR DEPLOYMENT. Nothing here changes Phase7-10 contracts or enables a writing endpoint. validation/lab-model.cjs and lab.rules.json are experiments, not a complete production adapter or Rules policy.

## Requirements retained

Keep the existing HTTPS gateway, protected versioned HMAC key provider and Phase7 byte protocol. Do not give ESP32 a service-account credential, permit direct arbitrary Firebase paths, or replace HMAC with an API key. The protected registry chooses the authorized sid; the supplied sid is checked. Node1 stays node001/string"1"/numeric1; legitimate reused Node3 configuration remains unchanged.

Only server-confirmed admission is durable. RAM/SDK offline queuing cannot justify202 across process death. No cloud connection means503/unknown, not404 and not accepted. Signed UTC/measurement freshness and stable operation/body/reading IDs retain the current semantics. An existing receipt may be queried with fresh signing metadata without generating another operation or updating last_seen.

## Proposed logical state (all names illustrative/new, never deployed)

~~~
private_ingestion/nodes/{sid}/
  registry/{deviceHandle}: logicalNode, sid, active, keyId, version, secretReference
  operations/{deviceHandle}/{operationId}: immutable digest/body/readingId/keyVersion;
      state=PENDING|INFLIGHT|COMPLETE|CONFLICT|REVOKED;
      owner, leaseUntil, attempts, nextAttemptAt
  nonces/{deviceHandle}/{nonce}: operationId
  readingOwners/{readingId}: deviceHandle + operationId + digest
  pending/{operationId}: schedule/lease reference

sensor_reading/{sid}/{readingId}: existing exact eight-field telemetry
streetlight/{sid}/last_seen: existing measurement UTC
~~~

The existing public worker/dashboard paths and field types remain authoritative application views. The private branch holds metadata/replay/outbox state, never HMAC bytes, Firebase tokens or personal SIM data. No direct browser/device access. One trusted immutable administrative binding must prevent two device handles from occupying one sid; provisioning and monotonically advancing revocation/version epochs remain separate from ingestion.

A separate RTDB instance would better isolate private state from the current fault worker's root transactions, but reintroduces a cross-instance delivery boundary and additional resource/credential management. No atomic multi-location update spans instances. Putting everything into the current application root avoids that extra instance but requires reviewing worker root access/contention; it is not automatically simpler.

## Baseline implementation: transaction at the per-node common ancestor

A single SDK runTransaction, or bounded REST GET-ETag/conditional-PUT loop, at one node's aggregate checks the current registry, existing operation/digest, nonce and reading owner, freshness and outstanding queue cap, then writes nonce+operation+reading index+pending intent together. On412 re-read/recompute; do not overwrite the winner. A repeated matching operation returns its existing state without admitting a second nonce. A changed operation body, reused nonce or different operation claiming the same reading is rejected.

This preserves the crucial admission invariant without distributed locks. Registry changes under that same aggregate change its ETag; a stale admission must retry and observe revocation. Never HMAC-sign, send telemetry, allocate external resources or mutate another database inside a retryable transaction callback. Handle initial null cache; null is not proof that the server is empty.

This approach is easy to reason about for experiments, but transactions/CAS involve the selected subtree. Retaining all operation history there makes transfers/contention grow with history; billing is not fixed per operation. The lab aggregate grew from134bytes to4950bytes for eight completed operations, about602bytes per operation in that reduced schema. That number excludes full production metadata, indexes, retention and transport overhead. Do not use an unbounded root/per-node-history transaction as a production implementation.

## More efficient alternative: guarded atomic fanout

The experiments also demonstrate a viable improvement: create-only nonce, operation and reading-owner leaves in ONE atomic multi-path update, with Rules enforcing uniqueness AND mutual backlinks in the proposed merged newData. No parent write grant may bypass those leaf conditions. A missing nonce backlink, existing nonce or conflicting reading rejects the entire update.

This matters: RTDB can enforce conditional admission without downloading all history. A blind PATCH cannot. The guarded experiment admits exactly one of two concurrent operations sharing a nonce, leaves no orphan operation/index and rejects a repeated create. On repeated-create denial the gateway must read the exact existing operation and validate digest/binding before returning its prior receipt; permission denial alone does not establish a duplicate.

A deployable version additionally needs complete schema/immutability/state-transition Rules, current registry/version checks on every relevant path, queue-cap admission under concurrency (for example a bounded control counter updated with expected-old-value validation in the same batch), lease fencing, indexed recovery queries and tested retention. Those parts are NOT supplied by the minimal guarded experiment. Do not infer full security from its few successful assertions.

One may combine bounded admission-control transactions with guarded fanout, but two separate writes are not one admission transaction. Either include the counter/control change in the same validated batch or design a recoverable reservation state machine. Document the invariants and test every gap before implementation approval.

## Outbox delivery and receipts

1. Authenticate and durably admit the operation as PENDING. Return202 only after server commit is confirmed.
2. A trusted recovery dispatcher atomically claims that operation with an owner/lease/version fence. It must re-read active registry state and obey a bounded retry/backoff policy.
3. Conditional-create sensor_reading at the existing deterministic key. If already present, compare the exact canonical eight-field value. A different value is a conflict; never overwrite it.
4. Advance last_seen using a transaction/CAS maximum of MEASUREMENT UTC, not delivery time. An older/replayed request cannot refresh liveness.
5. After confirming both effects, atomically transition the owned operation to COMPLETE, remove pending intent and leave a durable receipt. Include Rules checks that prevent claiming COMPLETE before already committed matching projections where feasible.
6. Only a confirmed COMPLETE produces200 committed. A failure after reading but before heartbeat/receipt leaves recoverable work. A lost response after COMPLETE requires a same-operation receipt read, not a new reading.

The prototype exercises this split-effect state machine over actual RTDB and survives real child-process termination after reading and after heartbeat. It is still an idempotent outbox, with temporary partial visibility. Switching the ledger's storage engine does not itself make all steps atomic.

A single atomic final fanout of telemetry+heartbeat+COMPLETE could remove those intermediate states only if create/identical-existing checks, registry/version/lease fencing and monotonic heartbeat are ALL enforced in the same proposed write. Pre-reading the heartbeat and sending an unconditional old value is unsafe. Different current writers and create-only existing telemetry must be handled. A root SDK transaction is another possible common boundary, but needs root read/write authority and conflicts with fault/energy/metadata activity. Neither version is implemented or validated as a complete replacement here.

REST if-match on PATCH is documented unsupported and returned400 in the emulator. Therefore do not propose a conditional multi-location PATCH by attaching an ETag. Use a genuine transaction/CAS at a common ancestor, or a complete guarded multi-location Rules protocol. These are different mechanisms. [REST conditional method matrix](https://firebase.google.com/docs/reference/rest/database).

## Authentication and revocation boundary

Use ordinary Rules-constrained service identities, not a default privileged Admin runtime. Separate provisioning authority from application service identity; keep Auth token minting outside ESP32/gateway. Per-node scoped service identities reduce blast radius but add issuer/caching/role management. The current Phase7 adapter uses one fixed UID/claims for all registered nodes, so introducing per-node service identities is a reviewed change, not an existing guarantee.

Rules may consult current active/version metadata on every final projection write, fencing a stale gateway request after cloud revocation. In tests that blocks a new reading after the cloud active flag changes. Already committed data is not undone: revoking after the reading exists can leave that reading without a heartbeat/receipt. Define ordering as revocation blocks writes linearized AFTER it, not retroactive deletion. An expired/stolen HMAC key, service ID token and privileged administrator are distinct threats.

RTDB Rules do not verify the existing custom HMAC protocol or securely hold its signing keys. The gateway remains trusted for key proof and canonicalization. The service must not grant itself registration/version/active changes. A stolen shared service token or privileged worker can have wider authority than a stolen single device key; IAM/Rules/provisioner separation remain mandatory. Lab unsigned tokens do NOT demonstrate genuine-token issuance, refresh, signature verification or IAM.

## Recovery availability and retention

A scheduled supervised process or a durably retried event handler must scan indexed pending/expired work. Do not fire-and-forget after replying from a scale-to-zero HTTP instance. Event deliveries/retries must be treated as duplicate-capable; keep leases and idempotent effects. Trigger configuration, backoff/dead-letter handling and scheduled reconciliation are real operational components, not eliminated by choosing Firebase. [Function retry semantics](https://firebase.google.com/docs/functions/retries).

Bound processing and receipt lookup deadlines. If Firebase is unavailable, this design cannot promise newly durable admission or authoritative receipt404. ESP32 retains the exact original journal operation and retries later. The Node/Web SDK's local cache/pending writes are not durable server receipts. [Web offline/session limitation](https://firebase.google.com/docs/database/web/read-and-write).

Nonce/operation/reading-owner retention needs explicit security semantics. Do not delete a nonce while an otherwise valid signed request can be admitted, or remove an operation/reading tombstone while an old operation can be replayed with fresh signing metadata. Retiring keys/epochs and archiving must prevent resurrection. Sharding by day is not sufficient if the same reading/operation can be claimed in another shard. Both A and B require rollback/version barriers and retention design.

## Evidence boundary

validation/experiments.test.cjs has28 passing experiments: actual ETags, unsupported conditional PATCH, concurrent SDK updates, unsafe and guarded fanout, durable CAS admission, signature/cross-node denial, revocation, interrupted writes, lease recovery, two real child-process terminations and original SQLite boundary characterizations.

The reduced CAS model and minimal guarded Rules are separate experiments. They are not one assembled, complete, deployable Firebase-only system. There is no migration, deployed Rules change, production service or new firmware. Cloud auth, kernel/storage guarantees, latency over actual GPRS, production-size retention and optimized final-commit protocol remain NOT VERIFIED.
