# Phase 10: isolated receipt-only HTTPS bootstrap

Local implementation complete; staging remains DISABLED. Full report: ../../docs/security/phase10/PHASE10_IMPLEMENTATION_REPORT.md.

Only Node built-ins are required by this runtime. It reuses the unchanged Phase7 protocol and HTTPS request/response handler. No Firebase dependency, credential, writer, admission, dispatch, scheduler, enrollment or recovery is composed into the receipt process.

## Reproduce local validation

From the repository root on this prepared Windows workstation:

~~~
python backend/ingestion-phase10/validation/run_validation.py
~~~

This generates disposable two-day local certificates in task Temp, seeds synthetic ledgers in Temp in the TEST PARENT ONLY, runs actual localhost TLS/child-process tests, and reruns the unchanged Phase7/8 suites using already installed dev tools/emulator cache. It writes only this Phase10 validation directory and task Temp; no Arduino build/upload or cloud request is needed. Run --phase10-only for only the new 63 checks. Fresh Phase7/8 certificate substitution is confined to test-process require.cache; old fixture JSON and outputs remain untouched.

Prerequisites: Node24.14+ within24.x with node:sqlite and setAuthorizer; Python; installed Git OpenSSL. Full regressions additionally need existing Phase7 dev dependencies, cached RTDB emulator, Java21 at the path in the runner and the existing Phase8 native binary. No dependency installation/update occurred. The real staging profile additionally requires reviewed SQLite>=3.51.3; installed3.51.2 is used only for disposable local tests. Review runtime documentation before changing the pin.

The tests start and stop the actual bootstrap themselves; no standalone listener is left running. To exercise the local CLI, first prepare a disposable existing synthetic ledger/profile using the test helper, not production data. The profile requires an absolute existing ledger path, expectedInstanceLockPath(ledgerPath), fresh local CA/key/cert paths/fingerprint, exact .test hostname, fixed audience, and matching synthetic references. Then run:

~~~
node backend/ingestion-phase10/src/cli.cjs --config <absolute-disposable-local-profile.json> --synthetic-local
~~~

No implicit startup or auto-provisioning occurs. A missing ledger is rejected. The test helper seeds fixtures only when explicitly invoked in a test process; never use it for staging. CLI logs omit paths/addresses/device IDs. Stop with Ctrl+C and verify shutdown. Never use --synthetic-local on an exposed host.

## Deliverables

- src/: configuration/TLS validation, immutable capability composition, protected provider contract, bounded HTTPS listener, read-only ledger, decision logs and ledger-bound lock.
- config/staging.disabled.json: null real endpoint/credential references, enabled=false.
- fixtures/: public offline synthetic provider only.
- test/: actual TLS, authentication, SQL protection, restart, import graph and outbound-call checks.
- validation/: reproducible runner, sanitized results, preservation and exact new-file manifests.
- deployment/: disabled Linux proposal; no real-provider driver installed.
