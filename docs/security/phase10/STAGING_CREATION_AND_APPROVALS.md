# Separate Firebase staging creation and approval plan

STAGING FIREBASE PROJECT: NOT CONFIGURED

Owner's confirmed response remains: "No approved staging environment yet; prepare the plan." No cloud creation, account login, resource purchase, Rules/IAM change, identity issuance or live Firebase request was performed in Phase10. Prior local access inventory remains in docs/security/phase9/STAGING_CLOUD_INVENTORY.md; it was not treated as a live account inventory.

| Evidence | Status |
|---|---|
| Approved staging project ID/number, instance, region |NOT CONFIGURED / NOT VERIFIED|
| Deployed staging/production Rules and IAM/inherited access |NOT VERIFIED|
| Genuine Firebase ID tokens, issuer, refresh/revocation |NOT VERIFIED|
| Billing linkage, current charges, budgets |NOT VERIFIED|
| Approved ingress hostname, DNS ownership, real chain/root |NOT CONFIGURED|
| Real Node1 provider/key and hardware HMAC run |NOT ISSUED / NOT VERIFIED|

The receipt-only service needs none of the Firebase resources or credentials below to evaluate an existing local receipt. Cloud creation can be reviewed separately without granting that runtime a Firebase role.

## Exact future operator procedure (do not execute without authorization)

1. Obtain written owner approval for a NEW Firebase/Google Cloud project, the organization/account, unique chosen project ID, permitted operators and any billing link. Do not attach Firebase to existing production project luminagrid-cf8c4. Do not invent an available staging ID here.
2. In Firebase console on a trusted signed-in workstation select Add/Create project and Create a new project. Enter the approved name, inspect the generated project ID and edit it to the approved available ID before confirming. Do not select the production project from the existing-project picker. Disable optional Analytics for this limited pilot unless separately requested. Create only after confirming the resource summary.
3. In Project settings > General record actual project ID and project number in private evidence; independently verify both differ from production. A new app registration or a staging-looking database name within production is insufficient isolation. A Firebase project corresponds to a Google Cloud project. [Firebase project model](https://firebase.google.com/docs/projects/learn-more).
4. Review plan/quotas and organization restrictions before any billing connection. Keep optional products disabled. Link billing or purchase hosting only with separate cost approval; configure approved budget/usage alerts. Actual cost and plan remain NOT VERIFIED.
5. In the new project's Databases & Storage > Realtime Database choose Create database. Select the owner-approved region after reviewing location implications. Choose Locked mode, not Test mode. Confirm creation only for the new project. Verify the resulting Rules are deny-all for ordinary clients and record actual instance/origin/location. Locked mode does not remove privileged administrative access. [Official RTDB setup](https://firebase.google.com/docs/database/web/start).
6. Review Google Cloud IAM including organization/folder inheritance, default identities and automation. Keep production access excluded; do not grant the receipt runtime Owner/Editor/Admin or attach ADC/service-account JSON. Store any raw member list privately. No runtime token or Auth user is needed now.
7. Do not deploy the old candidate Rules automatically. Export the new deny-all policy and SHA256 read-only through the console for review; compare the full tree/ancestors with phase9/FIREBASE_RULES_COMPARISON.md. A later writing policy needs complete emulator tests and separate deployment approval.
8. Optional explicit read-only inventory on the authorized workstation: firebase projects:list --json; firebase database:instances:list --project <approved-project-id> --json; firebase database:get /.settings/rules --project <approved-project-id> --instance <actual-instance-id> --output <private-evidence-file>. Verify the actual CLI supports these commands; always supply project/instance, avoid global alias changes and --debug, and do not paste tokens/raw private exports into chat.
9. Independently approve the ingress host/domain, hosting/storage ownership, real certificate chain/root fingerprint and TCP routing. Stage a private profile outside source using config/staging.disabled.json as a schema; retain enabled=false until reviews/authorizations and patched-runtime validation are complete.
10. Produce a dated redacted manifest of actual project/instance ownership, full Rules hash, IAM review, billing decision and endpoint proof. Claims of cloud readiness require this evidence; local emulator tokens and JSON booleans are insufficient.

## Separate gates

- Approve project/resource creation and any spend.
- Implement/review the protected provider driver; approve patched Node/SQLite and actual Linux hosting/storage/sandbox tests.
- Authorize real test-only Node1 key provisioning in an isolated administrative ceremony.
- Approve deployment/public endpoint and certificate operations after those artifacts are reviewable.
- Authorize a separate isolated ESP32 provider/endpoint integration and hardware upload; preserve production/reused Node3 identity.
- Run ONE non-writing authenticated receipt test with independent no-write evidence.
- Resolve all later writing blockers and authorize one measured staging write separately.

## Later writing blocker retained

backend/ingestion-phase7/src/firebase-adapter.cjs::createRestrictedFirebaseAdapter currently places an ID token in an auth URL query. It remains unchanged and fails the Phase9 stricter no-token-in-URL requirement. Do not silently replace this with an undocumented ID-token Bearer header or privileged Admin/OAuth access. See phase9/TOKEN_ISSUER_AND_REFRESH_DESIGN.md and FIRST_STAGING_WRITE_BLOCKERS.md. Genuine cloud token/Rules/IAM behavior still requires authorized verification; receipt-only has no such dependency.
