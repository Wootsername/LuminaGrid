# LuminaGrid Phase 6: device authentication and Firebase security review

Review date: 2026-11-18 (Asia/Manila). Design/offline validation only.
Repository discovered from the working environment:
C:\Users\ASUS\OneDrive\Desktop\luminagrid-dashboard

## 1. Decision and verified milestone

Recommend a separately hosted, per-device authenticated HTTPS ingestion service
for the four-node pilot. Use a unique versioned HMAC key per physical device,
server-authoritative device-to-sid bindings, durable replay/idempotency controls,
and a restricted Firebase runtime identity. Keep provisioning/Admin credentials
in separate trusted administration/worker processes, not on the ESP32 or in an
internet-facing unrestricted write proxy.

This is a proposed architecture, not an existing service. No production firmware,
Phase 5 transport, dashboard, backend service, deployed Rules, or records changed.
No live Firebase operation, credential issuance, flashing, deployment or write
test occurred in this review.

The supplied physical log establishes authenticated HTTPS to the actual RTDB:
https://luminagrid-cf8c4-default-rtdb.asia-southeast1.firebasedatabase.app
TCP completed in 827 ms; ESP32 TLS completed in 8435 ms with error 0, certificate
chain and hostname verified, complete HTTP 401, and verified cleanup.
Record secure Firebase endpoint reachability as DEMONSTRATED BY OPERATOR.
Read authorization was DENIED. Device identity authorization and writes are NOT
VERIFIED. This milestone is not downgraded because the unchanged sketch footer
contains a static author hardware-validation label.

No DNS, plain HTTP, example.com TLS or unauthenticated Firebase diagnostic was
repeated. The DNS rejection's exact cause and any modem hostname-length limit
remain NOT VERIFIED.

## 2. Current authentication and identity evidence

Production firmware:
C:\Users\ASUS\OneDrive\Documents\Arduino\LuminaGrid_Firebase_Test\LuminaGrid_Firebase_Test.ino

- Lines 1, 161: ENABLE_USER_AUTH and UserAuth(API_KEY, USER_EMAIL,
  USER_PASSWORD, 3000); initializeFirebase():573 calls initializeApp():619
  with getAuth(user_auth). This is user Email/Password authentication over Wi-Fi,
  not a proven per-device provisioning system. Installed FirebaseClient metadata
  says 2.2.13; its UserAuth constructor stores the fourth argument as expire.
  Actual account UID, uniqueness, provider settings, claims, token refresh success
  and deployed authorization are NOT VERIFIED.
- initializeFirebase():604 calls ssl_client.setInsecure(). Therefore the current
  production Wi-Fi authentication path does not validate server certificates.
  Credential declarations exist in source; values were withheld. Neither this
  behavior nor credentials were copied into a new runtime implementation.
- getTimestamp():501 uses NTP UTC ISO or an uptime-* fallback. Firebase writes
  still proceed when the wall clock falls back. This conflicts with worker
  timestamp acceptance; see section 3.
- firebaseCallback():263 logs errors only, explicitly avoiding auth/debug token
  payloads. Wi-Fi connect logging prints the SSID; no SSID value was reproduced.
- Historical reused configuration: the file labeled Node 1 declares
  NODE_ID = node003, STREETLIGHT_KEY = "3", STREETLIGHT_ID = 3 (lines 16,24,26).
  Its provisioning comment at line 21 still refers to a Node 1 UID/key "1".
  The owner confirms the current physical test unit is Node 1, intended as
  node001 / string key "1" / numeric ID 1. The Node 3 values came from legitimate
  firmware reuse while adding a Firebase node; they are not proof of a physical
  Node 3, intrusion, or accidental identity change. This declaration establishes
  intended configuration, not cryptographic attestation. Preserve the source
  observation and Node 3 records; do not silently edit production firmware.

Phase 5:
LuminaGrid_GPRS_Firebase_Endpoint_Isolation/{.ino,IsolationCore.h,
FirebaseProtocol.h,OperatorIpv4.h,TrustConfiguration.h,TrustedRoot.h}.
BoardSecurePath::tcpConnect() takes the operator public IP while tlsConnect()
uses the full approved hostname, GTS Root R1, TLS1.2 and explicit operator UTC.
FirebaseProtocol.h::readOnlyRequest() deliberately sends no identity credential
and only a fresh random-child GET. This working transport is unchanged.

Dashboard:
js/auth.js:72 uses Firebase signInWithEmailAndPassword(). Lines 83-115 resolve
auth.uid -> authz/{uid} -> user/{user_id}, with legacy auth_uid/email fallbacks.
js/utils.js::requireRole():83 and _enforceFirebaseSession():105 use Auth plus
profile checks, but sessionStorage role/nav gating is UI behavior, not a security
boundary. DataService.addUser():668 uses a secondary browser Auth app and writes
user/authz records; deactivateUser():739 mirrors DB status without disabling
another Firebase Auth account. js/super-admin.js:5 only checks that a passphrase
is nonempty; its comment correctly says this is prototype UX. Live protection
depends on Rules, which were unavailable.

### Identity distinctions

| Identifier | Meaning | Authentication proof? |
| --- | --- | --- |
| ESP32 chip/MAC/board inventory identity | Physical inventory aid; not currently bound by enrollment code | No; an ID/MAC alone can be copied |
| node001/node003/node_id | Logical/display label | No; client-controlled text |
| sid / streetlight_key | Database key, e.g. string "3" | No; selects a record |
| streetlight_id | Numeric FK inside telemetry/metadata | No; must agree with authorized string sid |
| Firebase Auth UID | Identity named by a verified Firebase token | Only after token verification and authoritative authorization |
| Per-device provisioning secret/key | Independent device credential, proposed | Proof of key possession, not proof that sensor data is physically honest |
| Human Auth UID + authz/user | Dashboard human account and role | Separate from device credentials and service identity |

No getEfuseMac()/macAddress()-based enrollment was found in the production file.
The device_authz comment is evidence of intended mapping, not evidence that a
trusted mapping exists live.

For the pilot, inventory four physical boards, assign stable opaque device IDs,
and bind each to exactly one existing sid plus a logical label through trusted
provisioning. Never derive privileges from a submitted node_id, sid, MAC or email.
A copied node001 credential can impersonate node001 until revoked; it must not
authorize node002. Physical credential extraction remains a separate threat.

## 3. Actual telemetry and heartbeat contract

Sources: uploadSensorReading():658-810, updateHeartbeat():826, getTimestamp():501,
createReadingId():549 in the production firmware. Database.set<object_t>() writes
one full reading; Database.set<String>() writes the heartbeat separately.

| Destination / field | Source type and meaning |
| --- | --- |
| sensor_reading/{STREETLIGHT_KEY}/{readingId} | New record via set; ID is r_<millis>_<random hex> |
| current | JSON number, amperes, serialized to 3 decimals |
| voltage | JSON number, volts, serialized to 2 decimals |
| ambient_light | JSON number 0=daylight, 1=night; digital LDR, not lux |
| power_consumption | JSON number, instantaneous V*I watts, 2 decimals; not kWh |
| light_status | ON when V>=3.0 and I>=0.50, otherwise OFF |
| timestamp | UTC string YYYY-MM-DDTHH:mm:ssZ; uptime-* on failed clock |
| reading_id | Same string as the record key |
| streetlight_id | Numeric STREETLIGHT_ID; must match the authorized string path key |
| streetlight/{STREETLIGHT_KEY}/last_seen | Separate UTC string scalar, same formatter/fallback |

Current source eligibility intervals: telemetry 2000 ms and heartbeat 5000 ms;
failed-write delay 1000 ms, synchronous timeout 2 seconds. These are scheduling
eligibility values, not proven GPRS delivery rates. README and some worker
comments still describe older 10/30-second timing.

js/telemetry-time.js::parseTelemetryTimestamp() accepts canonical UTC strings
with seconds or exactly three fractional digits; rejects invalid calendar dates
and uptime-*. timestampAge() tolerates at most 15000 ms future skew.
backend/fault-service.js::isHardwareTelemetryFresh():85 requires both sensor and
heartbeat within 90000 ms. Classifier thresholds are 3 V and 0.50 A, digital LDR.
backend/energy-service.js::planIntervals():112 consumes unchanged timestamp and
power fields; gaps over 60000 ms are not integrated. It bootstraps a missing or
invalid cursor at the latest valid sample without adding historical energy.
Do not replace ISO strings with numeric server timestamps or clamp device elapsed
time in the existing records. Put proposed server receipt metadata in an
internal ledger, not in the eight-field telemetry contract.

Device-owned intent: append its own eight-field readings and update only its own
last_seen. Device must not set streetlight status, metadata/coordinates, faults,
notification content, maintenance, roles, configuration, counters or energy.

Backend ownership:
- fault-worker.js::runOnce():347 reads streetlight, fault_report, system_config,
  backend_state/fault/nodes; readLatestSnapshot():177 queries timestamp-ordered
  telemetry. claimNode():200 and applyEvent():269 use root transactions and own
  fault_report, streetlight/{sid}/status, notification, counters and
  backend_state/fault/{nodes,events}.
- energy-worker.js::processNode():155 reads sensor_reading/{sid} and its cursor;
  commitInterval():103 uses backend_state/energy/processed/{sid}/{intervalKey}.
  applySegment():57 updates energy_monthly/{month}, nodes, today and _applied;
  cursor is backend_state/energy/{sid}. system_config/energy_rate_per_kwh is read.
- Both use backend/firebase-admin.js::loadCredential()/initializeApp(), with no
  databaseAuthVariableOverride. Rules do not limit ordinary administrative
  access. Actual service-account IAM is NOT VERIFIED.

Worker commands remain npm run fault[:watch] and npm run energy[:watch].
Watch passes are awaited, approximately 2 s / 15 s after completed passes, with
recoverable errors logged. They are local CLI workers; no API listener, Functions,
Docker/process-manager/hosting setup was found in inspected source/package files.

Registration: js/node-registration.js::buildStreetlightRecord():120 and
js/node-management.js submit handler:67 write one streetlight metadata record with
numeric sid, operator latitude/longitude and Offline status, without last_seen
or device_authz. DataService.upsertStreetlight():184 replaces the record.
Browser uniqueness and max-id+1 allocation are not secure enrollment or
concurrency-safe trusted ID assignment. Do not auto-create a credential from it.

## 4. Existing Rules review and unknown live configuration

No pre-existing Rules source, Rules tests, firebase.json, .firebaserc or deployment
configuration was found, including hidden/ignored-file searches excluding
dependencies/.git. Comments in auth/data-service and README mention migration,
permissive or hardened rules; these are historical assertions, not live evidence.
No configured credential supported backend/firebase-admin.js's loader and the
CLI reported no OAuth tokens. No authorized deployed-Rules read was available.
Deployed Rules: NOT VERIFIED. Local-versus-live comparison: NOT POSSIBLE.

A 401 on one random path proves neither protection of sensor_reading nor absence
of an unauthenticated ingress exception elsewhere. An auth==null or unconditional
write grant could allow spoofed readings/heartbeats, false fault transitions and
energy poisoning. A parent .read/.write grant cannot be revoked by child denies.
.validate does not run on deletion; deletion must be denied by .write.
Read Rules are not filters; whole collections need appropriate collection/query
permissions. References: Firebase core syntax and Rules conditions below.

Offline references added here, never deployed:
- candidate-direct-auth.rules.json: device:true + exact auth.uid registry binding,
  Active status, registered string sid, create-only readings, exact fields,
  numeric/range/enum checks, key/FK consistency and heartbeat-only writes.
- candidate-ingress-boundary.rules.json: denies direct end-device writes; grants
  a dedicated ordinary Firebase runtime UID/verified service claim only append
  telemetry, read individual readings, and read/write heartbeat. It cannot
  mutate user/authz, maintenance, faults, energy, metadata or worker state.

Both deny anonymous/root access, role/registry writes and telemetry overwrites/
deletes. Human monitoring reads require a recognized Active role; device claims
cannot inherit human privileges. Notification reads are owner/query scoped and
only owner Unread->Read status updates are allowed. Energy reads are admin/finance;
maintenance reference writes are limited to admin or electrician-owned creates;
heartbeat timeout is admin-only and range-validated. Maintenance create validation
checks owner and bounded fields, not a full fault-assignment lifecycle; that
management policy remains a migration gate.

These are narrow reference policies, NOT drop-in production Rules. They
deliberately deny browser user/authz provisioning, node metadata CRUD, maintenance
updates/manual fault workflows and notification/counter creation. Current
DataService.addUser(), upsertStreetlight(), updateUser(), maintenance update and
notification generation would require reviewed extensions or trusted management
APIs. Do not deploy them and claim full dashboard compatibility.

Known tested direct-policy gap: a regex accepts 2099-02-31T00:00:00Z. It checks
shape/ranges, not calendar validity or recency. RTDB Rules lack Date.parse for
existing ISO strings; do not invent a new telemetry timestamp field to hide this.
The ingestion boundary performs actual calendar/freshness checks. Raw-byte body
size, ingress rate limits and distributed replay state also belong at that boundary.

Candidate bounds (not existing calibrated limits): 0..30 V, 0..10 A, 0..300 W;
ingress body cap 512 UTF-8 bytes; power agreement within 0.1 W. These must be
reviewed against hardware/calibration before pilot use. Source 3 V/0.50 A
classification thresholds are preserved; no production data was edited.

## 5. Direct Firebase Auth versus ingestion

| Dimension | A: separate Firebase Auth identity per device | B: authenticated ingestion |
| --- | --- | --- |
| Device authentication | Firebase ID token + device claim + UID registry binding | Unique per-device HMAC key; server verifies exact request |
| Enrollment | Trusted operator creates account, claim, sid binding | Trusted operator provisions key/version, inventory binding, server registry |
| ESP32 storage | Unique password and/or refresh token, protected at rest | Unique 256-bit key, version and pending request journal |
| Refresh | ID-token acquisition/refresh on device | Device has no Firebase token refresh; server runtime refresh occurs off GPRS |
| Validation | Rules good for path/schema isolation; ISO recency gap remains | Strict parser, time, routing, byte/rate limits and idempotency centrally |
| Revocation | Disable binding immediately; disable user + revoke refresh separately | Disable registry/key version; reject new requests, drain outbox with a revocation barrier |
| Infrastructure | Less custom hosting; extra Auth hosts/CA/DNS and token parsing on ESP32 | New maintained service, secret storage, durable ledger/outbox and monitoring |
| Credential compromise | Can forge own device until revoked | Same own-device risk; no cross-node authority from that key |
| Server blast radius | Trusted enrollment still critical | Unrestricted Admin proxy dangerous; constrain runtime Firebase identity |
| Four nodes | Feasible if refresh/Rules/provisioning are completed | Feasible, but not already hosted; availability/latency must be measured |

Option A exact flow: trusted enrollment creates an independent Auth UID with
device:true, maps device_authz/{uid} -> {streetlight_key:string,status:Active},
and never adds a human authz role. Email/Password sign-in uses
identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=<project API key>.
Refresh uses securetoken.googleapis.com/v1/token?key=<project API key> with
grant_type=refresh_token. Honor expires_in and replacement refresh tokens; schedule
before expiry with a GPRS timeout margin, persist securely across power loss,
and fail closed on refresh/auth failure. Both Auth hosts need their own reviewed
TLS trust, DNS and memory validation; only the database host is physically proven.

For RTDB REST, the documented Firebase ID-token format is ?auth=<ID_TOKEN>.
Do not confuse it with Google OAuth access_token/Authorization: Bearer, a
custom token before exchange, a Web API key or a service-account credential.
ID tokens last roughly one hour; refresh revocation does not instantly invalidate
every issued token. Consult live registry status in Rules for prompt device
deactivation. Token query strings must be redacted in logs. No actual token or
account was created here.

Option A is acceptable for a specifically scoped staging/lab identity after
Rules review. It is not a defensible pilot solely because a password was hardcoded
or an API key is present. Firebase API keys identify project/app; they are not
device authentication secrets. Account creation from the browser is not proof
of admin authorization.

## 6. Recommended ingress design and authorization matrix

Choose B, with a restricted ordinary Firebase Auth runtime identity (illustrative
UID ingress-service, verified service:telemetry-ingress claim) as tested by the
ingress reference policy. Its own secret/refresh material stays in server-managed
storage. Keep separate provisioning/Admin credentials in trusted administration
and current workers. Do not put an unrestricted Admin credential in the
internet-facing runtime and assert that application allowlists limit its IAM.
Admin databaseAuthVariableOverride can provide defense in depth, but a process
holding a full administrative credential can omit it; it is not a hard
compromise boundary. RTDB IAM should not be assumed to be path-scoped.

Device -> validated HTTPS -> fixed ingress route -> authenticated device binding
-> durable validation/replay ledger/outbox -> restricted RTDB writer.
Existing Admin workers consume the unchanged readings/heartbeat; humans continue
using their separate Auth identities. No arbitrary Firebase URL/path/method proxy.

| Principal | Telemetry / heartbeat | Other application data |
| --- | --- | --- |
| Device 001 key | Only sid 1 through ingress, after authoritative binding | No RTDB read, roles, metadata, faults, maintenance or energy |
| Device 002 key | Only sid 2 through ingress | Same deny set |
| Device 003 key | Only sid 3 through ingress | Same deny set |
| Device 004 key | Only sid 4 through ingress | Same deny set |
| Restricted ingress runtime | Append validated readings on registered sids, inspect individual records, update heartbeat | No user/authz, configuration, metadata, maintenance, worker/fault/energy writes |
| Human admin | Monitoring/energy views; reviewed management capabilities | Provisioning/role changes through future trusted admin API, not sessionStorage |
| Electrician | Monitoring/fault views, owner notifications, assigned maintenance | No telemetry, roles, energy/config administration |
| Finance | Monitoring/energy/report views, owner notifications | No telemetry, maintenance, roles/config writes |
| Existing trusted workers | Required reads; faults/status/notifications or energy/state writes | Existing Admin privilege remains broad; do not expose worker credentials/API |

The 1..4 mapping above is an illustrative staging plan, NOT a verified live
inventory. The owner has confirmed the physical test unit is Node 1 with intended
node001/"1"/1. The observed node003/"3"/3 values record legitimate firmware reuse;
no second physical Node 3 is assumed. Synthetic Node 3 fixtures are logical
isolation tests, not an issued credential or physical provisioning claim.
The service UID/claim is also illustrative and must be provisioned separately
per environment. Devices never receive its Firebase credential.

ingress-authorization-policy.json is the detailed proposed contract. Device/key/
nonce/request metadata belongs in headers/envelope/ledger, not new sensor fields.
HMAC binds protocol version, intended audience, exact POST route, device/key
version, server challenge/nonce, request ID and SHA-256 of exact body bytes.
Validate metadata lengths/alphabet; constant-time MAC comparison; never trust a
client sid/path as authority. Require registered, active device and current key.

For a new request, validate a device-bound server nonce with 120-second expiry,
exact eight-field payload, byte cap, true calendar time, <=15 s future / <=90 s
past time, reading ID/FK, enums/numbers and proposed sensor consistency bounds.
Derive both RTDB destinations from the registry. A bad request must have no side
effects. Restrict/rate-limit challenge issuance and request delivery per device
and globally; key possession does not prove that a sensor measurement is honest.

Authenticate before returning an idempotency receipt. Same device/request ID and
same body hash returns the original result without reappending or refreshing
last_seen, even after a lost acknowledgement. A changed body conflicts. Consumed
nonce plus a new request ID is rejected. Receipt retention must cover the device
retry journal; existing reading hash/create-only checks remain the final duplicate
barrier after receipt expiry. Never generate a new reading ID merely on retry.

Durability is NOT implemented by the in-memory model. Before a pilot, use a
transactional shared challenge/receipt store and durable outbox. Reserve once,
create the target reading conditionally, update heartbeat with the original ISO
timestamp without regression, then mark delivery complete only after both paths.
On crash/retry, accept only matching stored hashes and preserve original receive/
measurement times. Reject conflicts; test crash after each stage and concurrent
revocation. No unbounded root transaction across a growing production database
is recommended for this service; current fault-worker root transactions already
make contention/cost a concern. A tiny staging reference root CAS is not a pilot
scaling solution.

A challenge plus upload may require extra round trips. Current measured TLS is
8.435 seconds, so a new TLS handshake per operation cannot be assumed to sustain
2-second source eligibility. Review authenticated connection reuse/bounded
challenge batching and actual delivery cadence before pilot use, while preserving
the workers' 60-second energy gap and 90-second hardware freshness semantics.
Server-held replay state avoids relying on the device clock for nonce expiry;
device UTC is still required for TLS and usable measurement timestamps.

## 7. Provisioning, revocation and hardware security

1. Inventory physical boards, firmware hashes and technician labels; treat MAC/
   chip ID as inventory only. The owner identifies the test unit as Node 1;
   preserve the historical node003/sid3 reuse observation without inferring intrusion.
2. Authorize each binding to one already registered streetlight and coordinates.
   Use a unique key per device AND environment, generated by a trusted CSPRNG.
   No shared fleet password, human login, API key, default key or Admin JSON.
3. Provision physically over a controlled channel; record only non-secret key
   fingerprints/version, binding, firmware, approval and custody metadata.
   Server stores device keys in a managed secret system with narrow access.
4. Protect ESP32 credentials/journal using a reviewed encrypted-storage/secure-boot
   plan. Flash encryption and NVS encryption are distinct; no such protection
   is verified here. Consider a secure element/asymmetric credentials for a
   stronger pilot. Never burn irreversible eFuses casually in this review.
5. Rotate one node at a time with an authenticated physical/admin process. Define
   an explicit bounded overlap or immediate cutover; the model uses immediate
   key-version cutover. Recover a lost key by technician re-enrollment, not an
   unauthenticated network reset. After power loss, retain request ID/body for
   retry and obtain a fresh challenge if needed.
6. Revoke registry/key version, invalidate sessions/challenges, stop/drain pending
   outbox work with a documented in-flight boundary, and monitor rejected traffic.
   For Option A also disable Auth user/revoke refresh; Rules binding denies
   remaining valid tokens. Revocation cannot undo telemetry already accepted.
7. Log only device alias/request receipt/error stage/latency and authorized
   operation counts. Never log keys, passwords, raw tokens/MACs or bodies.

Physical extraction or cloning of one credential remains possible without
verified hardware protection. Unique keys and server bindings limit cross-node
impact; they cannot make a compromised node's own telemetry trustworthy.

## 8. Offline results and limits

| Evaluation | Passed | Failed | What it proves |
| --- | ---: | ---: | --- |
| Real local RTDB Rules evaluation | 53 | 0 | Reference policy behavior under synthetic Auth contexts |
| Offline ingestion policy model | 40 | 0 | Analytical request/auth/replay/schema behavior, not a deployed service |

Both commands exited 0. No skipped tests were reported. These two result types
are deliberately separate; the model tests are not Firebase Rules evaluations.
Versions: Firebase CLI 15.36.0, rules-unit-testing 6.0.0, Firebase JS 13.4.0,
RTDB emulator 4.11.2; installed Java 21.0.8 and Node 24.14.0.
See validation/rules-emulator-output.txt, policy-model-output.txt and review-results.json.

Rules tests use synthetic authenticated/unauthenticated contexts and fictional
records in demo-luminagrid-phase6 and demo-luminagrid-ingress, on 127.0.0.1:19000.
They are real RTDB Rules evaluations, not a JavaScript reimplementation of Rules.
They do NOT verify signed JWT issuance, deployed Rules, production IAM, actual
enrollment, physical device credentials or GPRS behavior. Admin compatibility is
a Rules-disabled emulator fixture/source finding, not a cloud IAM test.

The analytical HMAC/policy model has no listener or Firebase SDK. It tests all
12 cross-node source/target pairs within its matrix case, MAC tampering, binding,
revocation, nonce expiry/reuse, idempotent no-heartbeat-refresh retry, schema/size/
time/path denial, and actual fault/energy pure functions consuming unchanged data.
Its synchronous in-memory commit does NOT prove concurrent/durable/outbox
behavior. Raw HTTP/duplicate-key parsing, rate limiting, KMS, hosting and crash/
revocation races remain implementation gates.

The Rules suite also covers anonymous writes, node001->node002 denial, protected
user/authz/maintenance/worker paths, unknown fields/oversize structures, numeric
types/ranges, record deletion/overwrite, human role/privacy access and restricted
ingress-service writes. One explicit passing test demonstrates the direct Rules
timestamp gap. Passing tests do not mean the references are production-ready.

Setup used installed Java 21.0.8, local Node 24.14.0 and pinned local test packages.
The first emulator attempt failed because Rules were outside its config root;
the isolated root/config was corrected. An unsupported config property was
removed before the final run. No production config was involved. Dependency
installation emitted upstream deprecation warnings; these review-only packages
are not an approved production service stack.

## 9. Pilot gaps that remain separate from endpoint success

| Gap | Required before a defensible pilot |
| --- | --- |
| Long-host modem DNS rejection / desktop IPv4 | Diagnose separately or use a maintained service hostname/network design; no undocumented limit assumption |
| Operator UTC / no revocation checking | Reviewed autonomous clock/bootstrap, restart policy and certificate lifecycle; preserve fail-closed TLS |
| Device token refresh if A chosen | Authenticate both Auth hosts, memory/size limits, expiry margin, reboot recovery and revocation test |
| Credential storage / provisioning | Unique secrets, secure storage, inventory binding, rotation/revocation, extraction response |
| Network/SMS recovery | Single UART owner, bounded retry/backoff, SMS arbitration, offline queue and stale-data policy |
| Long-running execution | Watchdog, brownout/restart/reconnect tests, heap monitoring and multi-day soak; a one-shot diagnostic is insufficient |
| Payloads/timeouts | Bound HTTP parser, headers, token sizes, duplicate keys and errors; measured GPRS cadence versus worker windows |
| Four-node isolation | Independent credentials, all cross-node negative cases, revocation of one without interrupting others |
| Server operations | Separate stage/prod, fixed routes, secret storage, durable replay/outbox, quotas, alerts, health monitoring and ownership |
| Human security migration | Obtain actual live Rules, reconcile authz/user links, replace unsafe migration exceptions and prototype admin gate through reviewed changes |

Do not transplant standalone Phase 5 entropy/ADC assumptions into sensor firmware
without review: SAR entropy and ACS712/voltage sampling need coordinated resource
use. No such integration was performed.

## 10. Proposed first controlled write and rollback (NOT executed)

Gate this behind explicit approval of design, target environment, credentials,
Rules and a separate isolated implementation. Prefer a separate staging RTDB
and staging ingress deployment with no production credentials or running workers.
Document the exact project/host, physical board, device handle/key version,
authorized string sid, eight-field payload and one reading ID. Seed only its
staging streetlight metadata through trusted setup; do not fabricate live data.

For selected B, a specifically authorized staging device proves possession of
its unique key to the fixed endpoint. The runtime uses its separate restricted
staging Firebase identity. Submit one measured, timestamp-valid telemetry
request, mapping exactly to sensor_reading/{approvedSid}/{readingId} plus that
streetlight's last_seen. Server-internal receipt/outbox records are staging-only.
No real streetlight history, roles, faults, energy or production state is touched.

Accept success only when device authentication and authorization pass, a trusted
staging inspection confirms the exact reading/FK/units/timestamp and heartbeat,
and one-retry/idempotency and wrong-node negatives produce no extra records or
renewed heartbeat. Record response/receipt/error stage without credentials or
body content. Existing pure worker contract checks are not a reason to start
production workers against a test node.

Before test, capture staging baseline, planned record ID and prior heartbeat.
On failure: stop the device/service test, disable the test key/registry and drain
or cancel its outbox with a revocation barrier. Do not weaken Rules or switch the
ESP32 to Admin credentials. Keep sanitized evidence. Cleanup only specifically
authorized staging records with expected-value/CAS checks; restore the prior
heartbeat only if it still equals this test's value. Never delete newer records
or reset energy totals. Prefer archiving/retiring the isolated test namespace
when rollback safety is uncertain. Rotate any test secret thought exposed.

Only after this test and the pilot gaps are reviewed should production rollout
proceed one enrolled node at a time, then all four. No write is authorized or
performed by this report.

## 11. Files, preservation, reproduction and references

All 583 protected pre-existing files match their
pre-review SHA-256 hashes; zero changed or missing. This includes current
production firmware, the entire Phase 5 project and existing repository source.
Pre-existing Git modifications and untracked files are preserved. The only new
Git-visible path is docs/. No production code was compiled or flashed in Phase 6.
See validation/preservation-baseline.json and preservation-results.json.

Files inspected include production .ino; Phase 5 .ino/support/report files;
js/firebase-config.js (public host/config shape only), auth.js, utils.js,
data-service.js, node-registration.js, node-management.js, super-admin.js;
backend/firebase-admin.js, fault-worker/service, energy-worker/service/diagnostics;
js/telemetry-time.js; backend/package.json and existing registration/telemetry/
fault/energy tests; README/.gitignore and repository/deployment filename searches.

New deliverables are confined to docs/security/phase6: this report, both
reference Rules files, ingress-authorization-policy.json, emulator config,
offline model/tests, pinned validation package/lock, output and preservation
evidence. New docs structure was introduced because no docs folder existed.
No existing root README, production/runtime file or working Phase 5 file changed.
validation/created-files.json lists deliverables; node_modules and regenerated
debug logs are dependency/runtime artifacts, not report source.

Reproduce from repository root:
- node --test docs/security/phase6/validation/policy-model.test.mjs
- python docs/security/phase6/validation/run_emulator.py
The launcher sets only child-process Java/cache settings, localhost/demo project,
and no production credential environment. It never runs login/deploy. Dependencies
are pinned in validation/package-lock.json and installed only in that review
folder. Cache files are under the task Temp directory.

Primary references (checked for this review):
- REST authentication/token formats:
  https://firebase.google.com/docs/database/rest/auth
- Auth sign-in/refresh:
  https://firebase.google.com/docs/reference/rest/auth
- Token revocation/session lifetime:
  https://firebase.google.com/docs/auth/admin/manage-sessions
- API keys:
  https://firebase.google.com/docs/projects/api-keys
- Rules inheritance/queries:
  https://firebase.google.com/docs/database/security/core-syntax
- Validation/deletion:
  https://firebase.google.com/docs/database/security/rules-conditions
- Admin privileges and limited access:
  https://firebase.google.com/docs/database/admin/start
- Local emulator setup:
  https://firebase.google.com/docs/emulator-suite/install_and_configure
- ESP32 NVS encryption:
  https://docs.espressif.com/projects/esp-idf/en/stable/esp32/api-reference/storage/nvs_encryption.html
- ESP32 flash encryption:
  https://docs.espressif.com/projects/esp-idf/en/latest/esp32/security/flash-encryption.html

The three most important next actions:
1. Obtain an authorized deployed-Rules export and reconcile physical board ->
   device identity -> logical label -> sid, using the owner's corrected Node 1 intent and retaining the reused source history.
2. Review the ingestion/runtime-identity/provisioning/durability design and stage
   its narrowly scoped Rules without altering production.
3. Authorize a separate isolated implementation and one staging telemetry test;
   retain production write/authentication status as NOT VERIFIED until evidence.
