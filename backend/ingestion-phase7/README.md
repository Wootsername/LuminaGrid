# LuminaGrid Phase 7 isolated ingestion

Offline implementation only. No existing backend route imports this directory. No production credentials, Firebase Admin SDK initialization, cloud listener, deploy command or firmware upload is included.

Start with ../../docs/security/phase7/README.md, ADR-007.md, PROTOCOL_AND_PROVISIONING.md and STAGING_WRITE_RUNBOOK.md.

## Reproduce local validation on this Windows machine

Requirements: Node 24.14.x (node:sqlite is experimental in this runtime), Python 3, Java 21 for RTDB emulator, pinned dev packages via npm ci, installed ESP32 core 3.3.12 and Arduino CLI, Git OpenSSL and Visual Studio C++ build tools. Paths are explicit in validation scripts. Runtime core uses only Node built-ins; firebase packages are offline/local test tools. No installed package is automatically registered in backend/package.json.

From repository root:
~~~
npm ci --prefix backend/ingestion-phase7 --ignore-scripts --no-audit --no-fund
python backend/ingestion-phase7/validation/run_tests.py
python backend/ingestion-phase7/validation/run_emulator.py
python backend/ingestion-phase7/validation/compile_prototype.py
~~~
The emulator uses demo-luminagrid-phase7, localhost port 19100, hub 14410 and logging 14510. Stop with a clear port-conflict error if those ports are occupied; do not kill another process. No live Firebase environment/credential is needed. Java's cached emulator is reused; an uncached installation may need a download.

run_tests.py regenerates a two-day localhost-only certificate with its synthetic private key in local temporary storage, then records separate protocol/model and actual HTTPS results. npm test also works after that fixture has been prepared. Emulator tests use actual local RTDB Rules and REST ETag conditional writes. Privileged test seeding/inspection is emulator-only; the adapter itself always uses the restricted ordinary synthetic ID-token identity. Cloud token issuance/IAM is not emulated.

The ESP32 prototype uses only core mbedTLS, compiles but is not flashed. Native C++ checks canonical bytes/rejection only; it does not execute ESP32 mbedTLS cryptography.

## Optional explicit local launcher

The launcher refuses an implicit npm start. To start it, first explicitly run the localhost demo emulator with the supplied configuration, prepare the TLS fixture, and choose a new local temporary directory whose name starts LuminaGrid-Phase7-. Within that directory use ledger.sqlite; use that same path on restart to preserve replay state.

Set FIREBASE_DATABASE_EMULATOR_HOST=127.0.0.1:19100. Production Firebase credential environment variables must be absent. Then:
~~~
node backend/ingestion-phase7/src/local.cjs --synthetic-emulator --ledger <absolute-phase7-temp-directory>/ledger.sqlite --cert <tls-fixture-directory>/localhost.pem --key <tls-fixture-directory>/localhost.key
~~~
It binds only 127.0.0.1 on an ephemeral port, requires HMAC requests and logs event/status only. It has no staging/cloud bootstrap or credential loader. Synthetic keys are public and authorize only this explicitly selected local demo. Use trusted test certificate validation in any client; never disable TLS checks. Ctrl+C stops admission, awaits recovery/in-flight jobs and closes the ledger. Abrupt process loss recovers through durable leases/outbox, not through clean-shutdown assumptions.

## Files and design

- src/protocol.cjs: strict signing/schema/canonicalization.
- src/ledger.cjs: trusted metadata provisioning, version rotation/revoke/recover, durable nonce/outbox/receipt transactions.
- src/engine.cjs: HMAC authentication and recoverable restricted delivery.
- src/firebase-adapter.cjs: ordinary-ID-token REST adapter; conditional create/monotonic heartbeat; localhost/demo default and explicit staging guard.
- src/https-service.cjs: authenticated TLS listener factory with strict headers/body limits and bounded safe responses.
- src/local.cjs: opt-in synthetic localhost runner with awaited recovery.
- fixtures/: public synthetic identities/vectors, not provisioned physical devices.
- rules/: dedicated staging candidate; never assumed deployed.
- test/: model, real HTTPS, real emulator, concurrency/process-interruption and native canonicalization checks.
- validation/: scripts and machine-readable output; all actual ledgers, build binaries and synthetic TLS private keys remain outside the source checkout.

No claim is made that a local test proves cloud IAM, physical HMAC execution, GPRS throughput, autonomous DNS/time, secure key storage or production readiness. See the ADR deployment blockers.
