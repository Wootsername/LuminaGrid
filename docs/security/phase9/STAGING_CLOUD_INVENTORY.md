# Phase9 staging cloud inventory and creation plan

Status: READ-ONLY INVENTORY / PLAN ONLY. Owner response: "No approved staging environment yet; prepare the plan."

STAGING FIREBASE PROJECT: NOT CONFIGURED

No approved project ID, instance, region, hostname or certificate was supplied. This means no approved staging binding exists; it is not a claim that every inaccessible cloud account has no projects.

## Available evidence

validation/cloud-inventory.json records the timestamped local observation:
- Installed project-local Firebase CLI: available; login:list found zero authorized accounts.
- Google Cloud CLI: unavailable.
- Firebase credential environment variables, default ADC file and backend/serviceAccountKey.json: absent. Only presence flags were read; no credential content was stored.
- Cloud project/instance/Auth/Rules/IAM/billing queries: not executed because no authorized session exists.
- Deployed staging and production Rules: NOT VERIFIED. No exported Rules file exists; local candidate files are not timestamped deployed evidence.

Known production project: luminagrid-cf8c4. Known production database: luminagrid-cf8c4-default-rtdb.asia-southeast1.firebasedatabase.app. These are exclusion references, not staging destinations.

| Requested inventory | Actual result |
|---|---|
| Approved staging project ID/number | NOT CONFIGURED |
| RTDB instance, origin, region | NOT VERIFIED / not supplied |
| Authentication providers, UID, claims, tenant, revocation policy | NOT VERIFIED |
| Deployed staging Rules and production Rules | NOT VERIFIED |
| IAM bindings/inherited organization access | NOT VERIFIED |
| Billing plan/account/status/current spend | NOT VERIFIED |
| Candidate ingress host/DNS/certificate/hosting account | NOT CONFIGURED |
| Actual token issuer/refresh | NOT VERIFIED |

The existing local Phase6/7/8 sources were read/indexed in validation/source-review-index.json. No deployed environment was inferred from a filename or project name.

## Authorized operator read-only inventory after account access exists

Do not paste credentials, CLI debug output, tokens or service-account JSON into a conversation. Sign in personally using the official CLI/console on a trusted machine; do not run login as an unattended agent or grant Owner/Editor merely to simplify export.

The installed CLI code supports these read-only commands (replace placeholders privately; do not run them with literal placeholders):
~~~
firebase projects:list --json
firebase database:instances:list --project <approved-project-id> --json
firebase database:get /.settings/rules --project <approved-project-id> --instance <actual-instance-id> --output <private-evidence-file>
~~~
Use explicit project/instance arguments; do not change a global current-project alias. Do not enable --debug or print auth tokens. Rules export may require additional existing authorized permissions; if denied, have an authorized owner export through the console rather than expanding runtime privileges.

Record evidence UTC, principal category (redacted), actual project ID/number, resource parent, instance/region/origin, Rules SHA-256 and retrieval method. Keep raw IAM member addresses/private configuration outside this repository and provide only reviewed redacted summaries. Inspect Firebase Authentication providers/users/claims and Google Cloud IAM/billing through their read-only console views; no claim is made that local CLI auth alone provides all those permissions.

Verify the approved staging project ID/number and RTDB resource parent differ from production; a staging-looking database name is insufficient. Inspect inherited IAM, automation service accounts, default compute identity and token-broker authority. No ingestion-runtime identity may administer production.

## Creation plan, separate authorization required

1. Owner chooses and approves an available project ID and organization/account; record its project number after creation. No project ID is invented here.
2. Separately authorize project creation. Create a new Firebase project, not another production-path prefix. Avoid copying production records, user accounts, private coordinates, secrets or IAM grants. Analytics/extra services are unnecessary for the receipt-only pilot.
3. Choose RTDB location before instance creation; Singapore/asia-southeast1 is a proximity proposal for the Philippines, not a verified staging region. Review availability, permanence and cost. Start with locked deny-all Rules, never test mode.
4. Decide Spark versus Blaze from required features/quotas and approve any billing link/budget alerts separately. Actual account costs remain unknown; see HOSTING_AND_DURABILITY_DECISION.md.
5. Review a staging Rules proposal and test it locally before a separate deployment approval. Do not apply the Phase6/7 candidate blindly or modify production Rules.
6. Keep provisioning/token-issuing administration separate from ingress. No real Firebase service identity or Node1 credential is created in Phase9. The initial receipt-only runtime needs no Firebase credential.
7. Owner approves hosting provider, persistent storage, DNS ownership and the real service hostname. Obtain the independently verified certificate chain/root only after that hostname exists.
8. Re-run read-only inventory and publish a redacted evidence manifest. Fill the disabled templates/staging-profile.json only with independently verified non-secret values; keep enabled=false until the relevant separate approvals.
9. Authorize service configuration implementation/review, Node1 test-only provisioning, deployment and hardware upload as distinct steps. A later telemetry write is another separate authorization.

No cloud command above was executed beyond local login availability inspection.
