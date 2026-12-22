# Phase 6 review artifacts

Start with [DEVICE_AUTHENTICATION_REVIEW.md](DEVICE_AUTHENTICATION_REVIEW.md).
These are design/offline validation artifacts, not production replacements.

- Selected design: authenticated per-device ingestion plus a restricted server Firebase identity.
- Reference alternatives: candidate-direct-auth.rules.json and candidate-ingress-boundary.rules.json.
- Detailed contract: ingress-authorization-policy.json.
- Real Rules tests: validation/rules.test.mjs; localhost demo projects only.
- Analytical model: validation/policy-model.mjs and policy-model.test.mjs; no HTTP service.
- Final results and source preservation: validation/review-results.json and preservation-results.json.
- Full new-file manifest: validation/created-files.json (excludes node_modules/debug logs and its own recursive hash).

No Firebase login/deploy/live write command is provided. The candidate policies
deliberately do not support every existing browser management workflow; review
the migration gaps before considering a deployment.

Reproduce from repository root:
1. npm.cmd ci --prefix docs/security/phase6/validation --ignore-scripts --no-audit --no-fund
2. node --test docs/security/phase6/validation/policy-model.test.mjs
3. python docs/security/phase6/validation/run_emulator.py

The emulator launcher uses the installed Java 21 under the Android JDK path,
a task Temp cache, and 127.0.0.1:19000 with demo-* project IDs. It explicitly
removes production credential variables from the child environment. It never
performs login or deployment. Install/location adjustments belong only in this
review launcher, not production configuration. A first invalid config is
retained as initial-config-rejected.json.txt; it is not used.

Pinned test tools: Firebase CLI 15.36.0, rules-unit-testing 6.0.0, Firebase JS
13.4.0. Local Node was 24.14.0 and Java was 21.0.8. These review dependencies
are not an approved production ingestion-service dependency stack.

## Owner identity clarification (Phase 7)

The physical ESP32/SIM800L test unit is Node 1: intended node001 / string sid
"1" / numeric ID 1. The observed node003/"3"/3 source values came from legitimate
firmware reuse while adding a Firebase node. They do not establish a second
physical Node 3, intrusion or an accidental change. The historical observation
is retained; production firmware and Node 3 records are not edited. Owner intent
is not cryptographic attestation. See the Phase 7 ADR and isolation fixtures.
