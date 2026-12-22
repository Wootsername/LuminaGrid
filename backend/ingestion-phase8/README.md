# LuminaGrid Phase8: secure cellular ingestion preparation

Isolated additions only; original Phase7/Phase5/production sources are unchanged. Read ../../docs/security/phase8/STAGING_READINESS_REPORT.md and its architecture/runbooks.

The Arduino sketch is:
C:\Users\ASUS\OneDrive\Documents\Arduino\LuminaGrid_GPRS_Secure_Ingestion_Isolation\LuminaGrid_GPRS_Secure_Ingestion_Isolation.ino

It combines copied Phase7 signing bytes with the verified Phase5 plain-TCP/ESP32 TLS/session architecture. It ships with an empty endpoint/trust profile and public offline synthetic credentials. The network-provisioning gate is disabled; no UART/journal/network action begins in that default profile. No real provider, hosted endpoint or production credential is invented.

src/service.cjs imports the original Phase7 engine/listener unchanged and adds a default authenticated receipt-only policy, exact HTTP Host guard, bounded application concurrency and drain. Positive writes are opt-in localhost-emulator-only. There is no public/cloud launcher, deployed route, token issuer or deployment command.

## Reproduce local evidence

Requirements: installed Node24.14, Python, Java21, existing pinned Phase7 dev dependencies, Arduino CLI/core3.3.12, Visual Studio C++ tools, Git OpenSSL. Dependency paths are explicit and validated in the scripts; no npm update or global Arduino-library replacement is needed.

From repository root:
~~~
python backend/ingestion-phase8/validation/compile.py
python backend/ingestion-phase8/validation/resources.py
python backend/ingestion-phase8/validation/run_unit.py
python backend/ingestion-phase8/validation/run_e2e.py
python backend/ingestion-phase8/validation/capture_preflight.py
python backend/ingestion-phase8/validation/verify_preservation.py
~~~

compile.py builds native C++ vectors/journal/response/session tests and the combined sketch for esp32:esp32:esp32 with explicit local TinyGSM0.12.0 and ESP_SSLClient3.1.3 --library paths. No upload occurs. All binaries are in a task-specific local Temp directory.

run_e2e.py creates a temporary synthetic root CA and SAN leaf for ingest.luminagrid.test, then uses actual certificate-verified Node TLS1.2 sockets and actual RTDB emulator Rules/REST calls. This reserved hostname is an offline fixture only; TCP targets127.0.0.1. Emulator database19200, hub14420, logging14520, project demo-luminagrid-phase8. Do not kill unrelated processes occupying those ports. It reuses Phase7's pinned tool installation read-only, with a byte-identical local copy of its candidate Rules. An uncached emulator installation may need a download.

Native BCrypt SHA/HMAC and the actual shared C++ canonicalizer produce request bytes; Node TLS carries those bytes; the actual Phase7 engine/SQLite/restricted adapter handles them; the native C++ parser verifies the returned receipt. This is not physical SIM800L or ESP32 BearSSL execution. Do not conflate native, actual TLS/emulator and unavailable hardware/cloud evidence.

capture_preflight.py prints only credential availability booleans and records explicit NOT VERIFIED cloud prerequisites. It never reads/prints credential contents, requests a live database or changes Rules/IAM.

No automatic retries, live staging writes, service deployment or physical testing are part of these commands.
