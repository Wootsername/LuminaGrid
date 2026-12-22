# LuminaGrid Phase9 staging-readiness report

Date: 2026-11-18 (Asia/Manila). Local review, configuration preparation and offline validation COMPLETE. Real staging infrastructure, cloud authentication and hardware authorization remain BLOCKED by explicit prerequisites.

STAGING FIREBASE PROJECT: NOT CONFIGURED
DEPLOYED RULES: NOT VERIFIED

Owner confirmed: "No approved staging environment yet; prepare the plan." No cloud resource, Rules, IAM, production record, firmware or prior project file was changed. No deployment, purchase, credential issuance, hardware upload/test or live Firebase write occurred.

## Inventory and evidence boundary

The installed local Firebase CLI returned zero authorized accounts; gcloud is absent; checked Firebase credential environments, default ADC and local service-account file are absent. Only presence flags/account count were recorded; no credential/account values were printed/stored. Project/instance/Auth/Rules/IAM/billing queries could not run. No deployed Rules export is fabricated.

Staging project ID/number, RTDB instance/region/origin, service hostname/root CA, current Auth config, genuine ID-token behavior, token issuer/refresh, IAM and billing are NOT VERIFIED. Not having an approved local binding is not proof no projects exist in inaccessible accounts.

validation/cloud-inventory.json contains UTC/access evidence and owner confirmation. validation/source-review-index.json indexes96 prior source/document/evidence files under requested Phase6/7/8 roots. The original firmware/isolation architecture and dependency evidence were inspected read-only; no earlier connectivity diagnostic was repeated.

Physical Node1 remains owner-declared, intended node001 / Firebase string"1" / numeric1. Historical production node003/"3"/3 came from legitimate firmware reuse and remains intact. No second physical Node3, intrusion or cryptographic attestation is inferred.

Preserved Phase8 evidence remains79 successful local checks, combined ESP32 build484,776bytes flash(36%)/65,484bytes global RAM(19%), verified localhost TLS/emulator flow, one-operation journal and receipt-only behavior. It does not establish physical HMAC/BearSSL/NVS execution or a live telemetry write. Phase9 did not alter/recompile firmware or reclassify unavailable tests as hardware success.

## Confirmed findings

1. Current Firebase adapter places its ID token in auth query parameters. This is the documented Firebase REST ID-token method, but fails Phase9's stricter URL secrecy requirement. A passing characterization test confirms the gap. No token was logged or sent to cloud. The validated adapter was preserved; TOKEN_ISSUER_AND_REFRESH_DESIGN.md prepares a separate transport migration/verification plan.
2. Structural JWT checks/unsigned emulator tokens do not prove genuine cloud authentication. Real issuer/audience/signature/expiry/refresh/revocation behavior is NOT VERIFIED. Ordinary Admin/OAuth bypass is not an acceptable fix.
3. Phase8 Controller's receipt-only path authenticates HMAC and sid before receipt_not_found and calls no admission, storage or recovery functions. An independent worker can still act outside that request, so pause/quiescence evidence is required.
4. Controller mode is a trusted mutable JavaScript property, not an immutable sandbox; existing Ledger auto-creates schema on opening. A safe hosted composition therefore needs capability restrictions, not just a mode label.
5. The new Phase9 preparation helper opens only an EXISTING ledger read-only/query-only, exposes no admission methods, omits Firebase credentials and dispatch-capable storage, and refuses a missing ledger. Tests show even an accidental mode mutation cannot create records. It does not start a listener or issue credentials.
6. Phase7/8 candidate Rules are byte-identical, with false root grants, create-only eight-field telemetry and protected-path denial. Phase6's ingress-service differs from current phase7-ingress. Heartbeat numeric sid/monotonicity/calendar/freshness are not all enforced by the candidate alone. Actual cloud ancestors/IAM remain unknown.
7. Retain a single-host persistent SQLite design for this small pilot if its storage/operations conditions can be reviewed. No OneDrive, ephemeral container disk, object-storage mount or multi-host/shared-network WAL. Managed PostgreSQL is a separately designed/tested alternative, not a silent replacement.

All findings cite concrete implementation/functions in the linked deliverables and validation artifacts.

## Prepared deliverables

- STAGING_CLOUD_INVENTORY.md: actual availability and explicit separate-project creation/inventory steps.
- FIREBASE_RULES_COMPARISON.md: complete candidate scope, inherited-grant concerns and missing deployed evidence.
- TOKEN_ISSUER_AND_REFRESH_DESIGN.md: ordinary service UID/claims, token URL gap, protected issuer/cache/revocation design and genuine-token test plan.
- HOSTING_AND_DURABILITY_DECISION.md: OptionA/OptionB comparison, conditional recommendation, cost basis and migration/failure plan.
- STAGING_TLS_ENDPOINT_PROFILE.md plus templates/staging-profile.json: null/disabled real values, exact host/audience/CA/limits and operator IP/UTC procedure.
- NODE1_TEST_CREDENTIAL_PROVISIONING_RUNBOOK.md: reviewed custody/binding/version/recovery proposal; no key issued.
- NON_WRITING_HARDWARE_TEST_CHECKLIST.md: complete authenticated404 evidence and independent zero-write/recovery checks.
- FIRST_STAGING_WRITE_BLOCKERS.md: explicit approval boundaries before a later measured write.
- validation/: offline checks/models, read-only receipt composition, fresh temporary test fixtures, regression and preservation evidence.
- CHANGED_FILES.md / validation/created-files.json: exact new paths and original-file hashes.

## Hosting and price decision

Recommend an operator-controlled single Linux VM, reviewed persistent local filesystem, supervised unprivileged Node, pre-provisioned read-only registry for first test, protected Node1 HMAC provider and no Firebase credentials/recovery. A TCP-only TLS passthrough front end avoids changing strict HTTP headers; cloud bootstrap and lifecycle controls remain unimplemented/unapproved.

A published2GiB DigitalOcean Basic example is$12/month; weekly images at20% make about$14.40/month before domain, separate consistent backups, tax/extra traffic/broker. This is a planning example, not actual account billing or a purchase approval. Managed PostgreSQL plus an app host is costlier and requires migration work. Actual region/provider/fsync/cost approval remains pending. See the hosting decision's dated primary-source citations.

The real ledger still uses WAL/FULL and durable outbox/receipts; backup rollback loses newer replay/revocation state. No cross-Firebase/SQLite exactly-once claim is made. Runtime review, missing-volume fail-closed behavior, retention, bounded TLS sockets, disk-full/restart/restore drills and monitored consistent off-host backups are mandatory.

## Final validation results

| Suite | Passed | Failed | Skipped | Scope |
|---|---:|---:|---:|---|
| New Phase9 readiness |36|0|0|Offline config/token lifecycle, URL-gap characterization, original policy and actual read-only temporary SQLite composition|
| Phase7 protocol/durability |59|0|0|Original synthetic/disk-model/process/worker-contract tests|
| Phase7 HTTPS |9|0|0|Actual verified localhost TLS|
| Phase7 RTDB integration |15|0|0|Actual local emulator Rules/REST/concurrency/process-kill recovery|
| Phase8 policy |6|0|0|Original receipt/default/admission/shutdown tests|
| Phase8 end-to-end |26|0|0|Actual localhost TLS1.2, native signed requests/receipt parser, real RTDB emulator, durable recovery|
| Phase8 native |47|0|0|Existing C++ signing/parser/journal/modelled modem-session binary|

Total198passing checks/tests,0final failures,0skipped. Cloud genuine-token/Rules/IAM/billing tests are NOT VERIFIED; physical hardware tests were NOT PERFORMED, not counted as passes. Prior compilation evidence is retained, not claimed newly executed.

The new tests cover production/alias rejection, missing host/CA, fixed audience, no permanent IP, public fixture rejection, wrong intended node/sid, no normal-write/recovery capability, HMAC/revocation/cross-node denial before404, pre-existing pending-outbox non-dispatch, stale lease/refresh/revocation/timeout/privacy behavior and missing-ledger refusal. Existing suites cover actual wrong-CA/hostname rejection and SQLite backup/rollback semantics.

New token-lifecycle tests use an injected offline verifier/exchange; they are not Firebase authentication. The URL characterization test PASS records a known blocker, not compliance. New configuration shape checks never authorize deployment/hardware/cloud actions.

A Windows NODE_OPTIONS backslash escaping error initially prevented the new regression wrapper from starting Node suites; its local path was corrected to forward slashes. The initial wrapper-error record is retained. No prior source/test/Rules was changed to make results pass. Fresh Phase9-only certificates are substituted in test-process memory so previous validation outputs/configs remain unchanged.

Evidence: validation/test-results.json, per-suite *-output.txt, rules-comparison.json, cloud-inventory.json, preservation-report.json. Commands are in README.md. Local test data/private synthetic TLS keys/binaries remain in task Temp directories; no operational secret was added.

## Readiness decision and next milestones

Phase9 preparation is complete, not cloud/hardware/write readiness. All real endpoint/configuration values remain absent and disabled. The owner can review concrete plans before authorizing any resource or credential action.

Next: approve the isolated project/hosting/security plan; separately implement/review safe bootstrap and real test-only provider; separately authorize infrastructure/identity custody/deployment/upload; then perform ONE authenticated non-writing Node1 receipt-only test with independent no-write evidence. Only after that succeeds and all write blockers are resolved should one measured staging telemetry write receive separate authorization.

Original production/Phase5/Phase7/Phase8 files and user work remain protected; exact final preservation counts are in CHANGED_FILES.md and validation/preservation-report.json.
