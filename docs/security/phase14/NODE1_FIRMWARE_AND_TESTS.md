# Node 1 receipt-only build and offline tests

## Sketch

`C:\Users\ASUS\OneDrive\Desktop\luminagrid-dashboard\backend\ingestion-phase14\firmware\LuminaGrid_Phase14_Receipt_Only\LuminaGrid_Phase14_Receipt_Only.ino`

The sketch reuses eight byte-identical Phase 8 transport/signing headers. UART2 stays at 9600 8N1 with ESP32 GPIO16 RX and GPIO17 TX, Serial Monitor at 115200, and the proven Smart carrier APN must match the modem's current `internet` configuration with empty credentials. The transport uses SIM800L plain TCP, the existing modem context protection/cleanup and the pinned TinyGSM 0.12.0 and patched ESP_SSLClient 3.1.3 in the Phase 8 project. ESP32 validates the TLS chain with a single independently pinned DER root, verifies hostname/SNI and signs the unchanged Phase 7 HTTP framing using SHA-256/HMAC-SHA-256. [Sketch](../../../backend/ingestion-phase14/firmware/LuminaGrid_Phase14_Receipt_Only/LuminaGrid_Phase14_Receipt_Only.ino), [Phase 8 verified patch](../phase8/ARCHITECTURE_AND_OPERATIONS.md)

`PilotProfile.h` ships intentionally empty. Any enabled profile must specify the actual assigned hostname as both permitted and configured host and provide its separately trusted anchor and SHA-256. A bounded fresh public IPv4 is a route only. Startup refuses to start UART without the approved profile and protected key. `EncryptedReceiptStore.h` requires existing Secure Boot and flash encryption, dedicated encrypted NVS keys at `lg14_keys`, and its own XTS-encrypted `lg14_nvs` data partition. The credential lookup is read-only and scoped to the exact endpoint/root/audience, device/key/version, active `node001` and streetlight key `"1"`. It rejects known public fixtures. Hardware provisioning and decryption are **NOT VERIFIED**. The generic board build uses the stock partition layout. Its SDK has Secure Boot and flash encryption disabled, so the built artifact cannot pass the protected-storage preflight. The physical test needs a reviewed security-enabled ESP-IDF/Arduino configuration, protected partition layout, secure provisioning and an authorized signed image for the actual chip revision. Build those separately after approval. Never set eFuses or overwrite the production board as part of this local check.

The one-shot client persists a fresh operation ID and fixed diagnostic body via a two-slot journal with commit and readback before sending. It retains them on failure and can validate the same journal identity after reload. The default deliberately stops at a pending journal for operator review; an independently approved future receipt recheck would reuse the identity/body with fresh Phase 7 authentication. It has no automatic retry or commit marker. There are no sensor reads, Firebase credentials, heartbeat operations or write dispatcher. The HTTP POST method and telemetry-shaped body are required by the unchanged Phase 7 wire protocol. Only the dedicated test identity and the read-only receipt endpoint are approved for this profile. An authenticated miss requires verified TLS and an exact 404 receipt body carrying the same request ID. The practical milestone also needs the matching safe server decision. An unexpected committed response stops evaluation for review. [Receipt classifier](../../../backend/ingestion-phase14/firmware/LuminaGrid_Phase14_Receipt_Only/ReceiptProbeCore.h), [existing read-only evaluator](../../../backend/ingestion-phase10/src/receipt.cjs)

## Reproduce local validation

Run the following from the repository root with the original pinned toolchains available. The scripts use the installed tools and disposable local fixtures. The compiler leaves its output in Windows Temp. Build scripts do not upload.

~~~powershell
python backend/ingestion-phase14/validation/compile_firmware.py
python backend/ingestion-phase14/validation/build_bearssl.py
python backend/ingestion-phase14/validation/test_relay.py
python backend/ingestion-phase14/validation/test_wsl.py
~~~

The compiler passed with exit 0, 434,524 bytes flash and 62,940 bytes static/global RAM. The linked application binary SHA-256 is `a3cbeb3568b5b40ff1faec28322f59fb610974ebd0c09b290d52fe03ee166eac`. [Compiler output](../../../backend/ingestion-phase14/validation/esp32-compile.txt), [compiler result and binary location](../../../backend/ingestion-phase14/validation/compile-results.json)

The Windows test client compiles the portable C engine from the pinned patched ESP_SSLClient checkout. It tests real TLS 1.2 across an in-process loopback relay with disposable chains and the actual protected Phase 12 receipt service using synthetic identities. The ESP32 wrapper was linked by the Arduino build. Actual ESP32 TLS heap usage, encrypted NVS behavior, SIM800L timing/network delivery, public Funnel, certificate issuance, and physical Node 1 authentication are **NOT VERIFIED**. [Native build](../../../backend/ingestion-phase14/validation/native-build-results.json), [relay tests](../../../backend/ingestion-phase14/validation/relay-output.txt), [WSL tests](../../../backend/ingestion-phase14/validation/wsl-output.txt)
