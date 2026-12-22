# LuminaGrid Phase 14 free-only receipt test

**Local preparation passed. Public Funnel and physical Node 1 authentication are BLOCKED. Maximum new cost is PHP 0.** Keep SQLite plus Firebase RTDB as the provisional Option A architecture. For the physical receipt test, use only the existing protected Phase 12 read-only SQLite service. Phase 13's paid proposal is superseded by the owner's PHP 0 decision. Preserve Phase 4-13 evidence.

## Feasibility and plan

| Decision | Phase 14 disposition |
| --- | --- |
| Temporary host | Existing Windows laptop and Ubuntu WSL 2, during a supervised session. The local Linux receipt runtime and Windows loopback path passed. Independent approval custody and eligible existing ext4 mounts are mandatory. |
| Public transport | Eligible Tailscale Personal Free, included `.ts.net` name, raw TCP 443 to WSL loopback 8443. The local relay tests support the design. Real Funnel and account payment-method status are **NOT VERIFIED**. |
| TLS | ESP32-managed TLS 1.2 with an independently trusted root and exact hostname, over SIM800L plain TCP. Opaque relay and lab CA tests passed. Issued chain and real cellular route are **NOT VERIFIED**. |
| Service | Unchanged Phase 12 protected files, independent current head, lock, read-only ledger and strict Phase 7 signed request. Node 1 binding is `node001`, streetlight key `"1"`, numeric ID 1. Synthetic Node 3 isolation was retained. |
| Scope | One authorized signed receipt lookup. No write backend, Firebase transport or nonce admission runs. Spark is a separate future capacity decision. |

Proceed in this order after the current local milestone: establish whether the owner already has independent custody and storage that pass Phase 12, verify a free account and assigned hostname, validate the actual TLS chain and protected Node 1 provisioning offline, then authorize one short public window for the single hardware query and withdrawal. If any gate cannot be met at PHP 0, keep the physical test blocked. [Host and TLS review](TAILSCALE_FUNNEL_AND_WSL.md), [zero-payment checklist](ZERO_PAYMENT_OPERATOR_CHECKLIST.md)

## Local evidence

| Check | Result |
| --- | --- |
| ESP32 compile | **PASS**, exit 0. `esp32:esp32:esp32`, Espressif core 3.3.12, TinyGSM 0.12.0 and patched ESP_SSLClient 3.1.3. Flash 434,524 bytes (33%). Static/global RAM 62,940 bytes (19%). The first build attempt hit its time limit. Continuing in the same disposable build directory completed successfully. |
| Native BearSSL over loopback byte relay | **6 passed, 0 failed, 0 skipped**. Lab RSA and ECDSA chain with intermediate, HMAC/strict HTTP acceptance, wrong Host/forwarded header/wrong key rejection, wrong root/hostname rejection before any HTTP, and generic/mismatched/truncated 404 handling. The short metadata report and unchanged ledger fingerprint and row counts verify read-only fixture handling. |
| Pinned Linux runtime on WSL ext4 | **8 passed, 0 failed, 0 skipped** using Node.js 24.22.3 and SQLite 3.54.1. Non-root read-only ext4 check and static systemd unit check passed. |
| Windows-to-WSL IPv4 loopback | **PASS** on an ephemeral byte echo, no system forwarding changes. |
| Hardware and live hosting | **NOT VERIFIED**. No ESP32 flash, real certificate/key issuance, public Funnel, paid subscription, account creation, deployment or live Firebase access occurred. |

[Compile evidence](../../../backend/ingestion-phase14/validation/compile-results.json), [BearSSL results](../../../backend/ingestion-phase14/validation/relay-results.json), [WSL results](../../../backend/ingestion-phase14/validation/wsl-results.json), [sketch implementation and test details](NODE1_FIRMWARE_AND_TESTS.md)

## Remaining prerequisites

1. Owner verifies an eligible Personal plan with no payment mechanism, included existing cellular data, approved supervised window, and independently retained current approval with valid distinct ext4 hosting mounts. Verify the actual systemd service identity, read-only paths, local bind, single instance, egress sandbox and shutdown.
2. Approve the assigned nonsensitive hostname, actual certificate custody and independently verified chain. Use the assigned hostname throughout SNI, certificate validation and HTTP Host. Verify the raw rule, carrier route and fresh public IPv4 if the existing DNS workaround is necessary.
3. Separately approve existing Node 1's secure storage, security-enabled signed build, distinct staging credential and diagnostic upload. The generic artifact cannot enable secure storage. Complete one authenticated 404 and match a single safe server event, then verify zero DB writes and shut down public access immediately. Generic HTTP connectivity or a generic 404 cannot satisfy this milestone.

The writing pilot remains gated by the supported authenticated Firebase transport review for the ID-token-in-URL blocker, writable SQLite startup lock correction and actual Spark capacity. These issues are separate from receipt-only hosting. [Spark sizing and writing blockers](FIREBASE_SPARK_CAPACITY.md)

All repository changes are confined to `backend/ingestion-phase14/` and `docs/security/phase14/`. The original-file hash audit includes prior repository work and existing LuminaGrid Arduino projects. [Preservation](../../../backend/ingestion-phase14/validation/preservation-report.json), [exact new files and hashes](../../../backend/ingestion-phase14/validation/created-files.json)
