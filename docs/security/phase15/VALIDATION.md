# Phase 15 validation and preservation

**Local readiness preparation is complete. Physical authentication remains NOT VERIFIED.**

| Evidence | Result |
| --- | --- |
| Phase 12 protected service suite | **17 passed, 0 failed, 0 skipped** under pinned Linux Node.js 24.22.3 / SQLite 3.54.1. Includes fail-closed missing credentials, wrong or restored authority, protected files, Node 1/Node 3 isolation, concurrency, safe stop and restart, and abrupt termination. |
| New WSL integration | **7 checks passed.** Loopback-only bind, receipt-only capabilities, Firebase-host profile rejection in configuration parsing, signed TLS 1.2 receipt through a raw loopback relay, strict Host and header enforcement, WSL listener closure, and identical snapshot fingerprint and rows. The signed fixture produced the matching authenticated 404 and safe event. |
| Windows integration | Windows verified TLS 1.2 and the exact disposable certificate SAN to both direct WSL origin and WSL relay. After shutdown WSL refused TCP on both ports. Windows briefly accepted TCP via its forwarding layer and then aborted before TLS, so immediate Windows TCP refusal was **NOT VERIFIED**. The Windows runner checks TLS unreachability separately. |
| Filesystem | Non-root ext4 read-only fixture check passed. Both actual required `/srv` paths are absent, so the hosting layout and independent custody remain blocked. Neither Windows nor WSL had an available Tailscale CLI, and no daemon was installed or started. |
| Earlier simulation | Phase 14 previously passed **6** native pinned BearSSL lab tests and compiled the disabled ESP32 artifact. Retained as historical evidence. Phase 15 did not repeat modem or general connectivity testing. |
| Physical and paid services | Live certificate and CA, Tailscale plan and raw relay, real cellular routing, board credential handling and physical Node 1 receipt authentication are **NOT VERIFIED**. New spend was PHP 0. |

[Raw integration results](../../../backend/ingestion-phase15/validation/local-results.json), [Phase 12 test output](../../../backend/ingestion-phase15/validation/protected-suite.tap.txt), [Phase 14 BearSSL results](../../../backend/ingestion-phase14/validation/relay-results.json).

## Reproduce the local checks

From the repo root on this Windows workstation, run `python backend/ingestion-phase15/validation/run_local.py`. It uses the preserved Phase 11 Linux archive and an unprivileged Ubuntu WSL process. It verifies the pinned SHA-256, generates disposable test CA files on local ext4, and invokes the unchanged Phase 12 tests using fixture scope. It also exercises separate loopback TLS and HMAC integration on Windows and WSL. The test-only relay passes TLS bytes without terminating them. Both Phase 15 temporary fixture directories were removed by the runner. Evidence contains only validation outcomes. No Tailnet or Firebase configuration is used.

The Windows probe initially treated lack of an immediate Windows TCP refusal as a shutdown failure. WSL had already verified both origin and relay closed. The final validation reports the TCP observation separately and directly checks that no verified TLS session is available after shutdown. A future public session still needs an independent external withdrawal check.

## Prior milestones reviewed

Phase 7 signing and bindings, Phase 8 ESP32 TLS and safe receipt workflow, Phase 9 provisioning controls, Phase 10 receipt-only composition, Phase 11 SQLite/runtime pin, Phase 12 custody and guard, Phase 13 hosting/credential evidence, and Phase 14 zero-cost approach and firmware remain intact. The original firmware's legitimate reused `node003` configuration is preserved. The physical test will use an isolated Node 1 test binding. [Phase 7](../phase7/PROTOCOL_AND_PROVISIONING.md), [Phase 8](../phase8/ARCHITECTURE_AND_OPERATIONS.md), [Phase 9](../phase9/NODE1_TEST_CREDENTIAL_PROVISIONING_RUNBOOK.md), [Phase 10](../phase10/ARCHITECTURE_AND_SECURITY.md), [Phase 11](../phase11/PHASE11_VALIDATION_REPORT.md), [Phase 12](../phase12/PHASE12_VALIDATION_REPORT.md), [Phase 13](../phase13/NODE1_PROVISIONING_READINESS.md), [Phase 14](../phase14/PHASE14_FREE_ONLY_REPORT.md).

## Changed files

Phase 15 added documentation in `docs/security/phase15/` and validation code and evidence in `backend/ingestion-phase15/validation/`. The hash audit checked 1,560 original files across the repository and 12 LuminaGrid Arduino project directories. Preexisting Git changes and prior milestones are preserved. [Exact Phase 15 file manifest](../../../backend/ingestion-phase15/validation/created-files.json), [Original file preservation evidence](../../../backend/ingestion-phase15/validation/preservation-report.json).
