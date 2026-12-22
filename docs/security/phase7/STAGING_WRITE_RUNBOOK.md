# First staging telemetry write: prepared only, NOT EXECUTED

Physical target: owner-confirmed Node 1. Logical identity: node001. Firebase key: string "1"; numeric streetlight_id: 1. Historical node003 firmware and Node 3 records remain intact. This runbook does not authorize deployment, key issuance, Rules/IAM changes, hardware flashing or writes now.

## Preconditions and stop conditions

1. Obtain explicit approval naming a separate staging Firebase database and staging ingestion hostname. Never use the current production database, its legacy aliases, or an unreviewed database sharing production records. The adapter rejects the known production project hosts even with stagingApproval=true. Independently verify project ownership in the console; DNS naming alone is insufficient.
2. Review deployed staging Rules and cloud IAM using authorized read-only access. The Phase 7 candidate is designed for an isolated database, not the existing dashboard. Apply any future approved staging policy through its separate review process. Record deny tests before issuing write authority. DEPLOYED FIREBASE RULES: NOT VERIFIED in this phase.
3. Provide an ordinary short-lived Firebase Authentication ID-token provider for the restricted ingress service identity/claims. Verify UID, service=telemetry-ingress, environment=phase7-staging, token refresh and revocation. No unrestricted Admin SDK, OAuth admin token, database secret, public write grant or credential-minting key may be present in the ingestion runtime. Do not print token query strings or enable HTTP trace logging.
4. Build an explicitly approved staging bootstrap using createIngestionServer and createRestrictedFirebaseAdapter with mode="staging", origin="https://<approved-staging-db-host>/", approvedStagingHost equal to that exact host, stagingApproval=true, stagingProjectId equal to the independently verified staging project ID, and no namespace. No such cloud bootstrap/deployment is supplied or executed here. Current src/local.cjs can only target the localhost emulator.
5. Place the ledger on an access-controlled durable local volume, outside this OneDrive source checkout. Verify backup/restore, single-host process ownership, storage monitoring and nonce/receipt retention. Do not initialize a fresh ledger over an unknown or lost production/staging history.
6. Through a separate controlled provisioning process, issue one fresh test-only 32-byte key to Node 1 and its secret provider. Suggested non-secret registry: deviceId=stage-node001-test, logicalNode=node001, sid="1", keyId=stage-node001-v1, version="1". This is a proposed mapping, not a credential issued by this work. Never use synthetic-device-a's public key as a staging credential.
7. Verify physical inventory against the owner's Node 1 intent, registry mapping and separate credential handoff. No second physical Node 3 is assumed. Pre-create only the approved staging streetlight/1 metadata through its authorized workflow. Registration latitude/longitude remain registration metadata, not fields in telemetry.
8. Prepare a separate approved Node 1 staging transport sketch. Preserve the demonstrated ESP32-managed TLS 1.2, CA chain, hostname validation and full SNI over SIM800L plain TCP, UART2 RX16/TX17 9600. Verify the new ingestion hostname's trust chain, autonomous trusted UTC/DNS, secure entropy, credential storage and durable retry record. The present signing-only sketch does not transmit.

Stop if any host, Rules/IAM evidence, time source, key provenance, ledger continuity or TLS validation is uncertain. Do not relax security to continue.

## One record and operation identity

Before constructing the body, obtain current trusted UTC and an actual approved sensor sample. Quantize A to three decimals and V/W to two; check the documented pilot envelope. Select exactly one reading ID in r_<digits>_<hex> format. Generate one unpredictable 128-bit request ID and nonce with a cryptographic random generator, not uptime/millis/random() or the public fixtures. Persist the request ID and exact canonical body before the first send so a reboot cannot create a second operation.

The eight-field contract is:
~~~json
{"current":1.800,"voltage":12.00,"ambient_light":1,"power_consumption":21.60,"light_status":"ON","timestamp":"<fresh trusted UTC ISO>","reading_id":"r_<unique digits>_<unique lowercase hex>","streetlight_id":1}
~~~
The values above illustrate formatting; they are not measured data or valid copy-and-send JSON placeholders. Replace with the one measured approved record and valid identifiers before signing. No node_id or extra fields.

Compute SHA-256 of the exact canonical bytes and HMAC using PROTOCOL_AND_PROVISIONING.md. Include the same durable request ID in the signature/header; record only non-secret operation metadata in the operator checklist. Verify locally that the signed sid matches trusted sid "1".

## Authorized test procedure after future approval

1. Capture the existing staging sensor_reading/1/<readingId> absence and streetlight/1/last_seen value using an independent authorized read identity. Verify there is no conflicting reading ID. Record the non-secret ledger/environment version and operator.
2. Over verified HTTPS, submit this one signed Node 1 record. Disable redirects. Never put a key in the URL/body/Serial Monitor.
3. Treat 200 committed as a verified completion receipt. Treat 202 as pending and 503/disconnect as ambiguous. Retry the SAME request ID and exact body, with a fresh signed UTC/nonce if needed. Never manufacture a new reading ID or sample timestamp to fix an ambiguous operation.
4. Independently read the staging record and compare every field/type and its path sensor_reading/1/<readingId>. Verify exactly eight fields and numeric streetlight_id=1. Compare last_seen to the measurement UTC, or a newer already-existing authorized measurement; a delayed retry must not advance it to delivery time.
5. Repeat the same authorized operation once. Confirm the same receipt, one row only, unchanged heartbeat and no extra append. Verify durable receipt after a controlled service restart if separately approved.
6. With the Node 1 test identity, sign a distinct negative request claiming sid 3. Expect 403 with no sid3/privileged writes. If a separately provisioned isolated Node 3 test credential is approved, also verify sid1 denial. Do not issue a second real credential merely to claim completion; bidirectional synthetic/emulator coverage already exists.
7. Verify unauthorized user/role/maintenance/fault/energy routes, malformed signature and direct device/anonymous Firebase writes remain denied. No positive privileged write test is needed.
8. Record the operator log, stored-value comparison, receipt ID, exact failure code if any and cleanup decision. A secure transport response alone is not device authorization or stored-value proof.

## Rollback and cleanup

Pause this staging identity and drain/reconcile any pending delivery before cleanup. Preserve the durable receipt/nonce audit state; do not delete it and then replay signed traffic. Revoke the test-only device key and staging service session as appropriate.

The restricted ingestion identity cannot delete or overwrite telemetry. Under a separate explicitly approved staging operator identity, remove only the one verified test reading if retention policy requires. Restore a prior heartbeat only after checking that no newer legitimate sample was written; never regress a shared heartbeat blindly. Do not touch Node 3, production records, faults or energy totals. Verify absence/restoration using the independent reader. Retain redacted evidence and stage cleanup authorization.

## Status at Phase 7 completion

Preparation and local proof: complete. Real key issuance, staging bootstrap/hosting, deployed Rules/IAM review, physical signing/TLS integration, first staging write and staging rollback: NOT EXECUTED / NOT VERIFIED.
