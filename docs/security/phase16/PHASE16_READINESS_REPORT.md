# LuminaGrid Phase 16 readiness report

**GO for owner-operated verification of existing storage/custody and the free account. BLOCKED for the hosted physical test. Physical HMAC authentication is NOT VERIFIED.** PHP 0 new expenditure.

## What Phase 16 found

| Gate | Result |
| --- | --- |
| Tailscale | Windows **1.104.7** is installed and already running. The local daemon reports a tailnet and assigned `.ts.net` name. Zero active public Funnel allowances were observed. Ubuntu WSL has no Tailscale client. Reuse the Windows installation first. The actual account's eligibility and billing status require owner review. |
| Storage and custody | Windows sees one online NVMe system disk and an online USB disk reported as NTFS. WSL has one mounted ext4 device and no eligible second mounted device. Both protected `/srv` mount paths, protected profile/key/TLS paths, service user/group and deployed pinned runtime are absent. No approved snapshot, current head, generation, signature, modes or independent custody can be validated from this layout. |
| Raw TCP and TLS | The installed CLI help advertises distinct raw TCP, TLS-terminated TCP and optional PROXY flags. The target design is public raw TCP 443 to Windows loopback forwarding to the protected `127.0.0.1:8443` WSL origin. Phase 15 lab evidence covers localhost TLS and byte-preserving relaying. A real issued chain, installed-daemon relay, public route, and external withdrawal remain **NOT VERIFIED**. |
| Board | The original Phase 14 application binary matches its recorded hash. Its empty approved profile and security-disabled stock SDK make it unsuitable for operational provisioning. The exact protected Phase 14 future build and the separate reversible RAM laboratory design both need authorization and qualification. |
| Offline validation | **6 passed, 0 failed.** Memory-only Node.js 24.22.3 / SQLite 3.54.1, fail-closed disabled profile, loopback requirement, Firebase hostname rejection, stock firmware build evidence and retained binary hash. The pinned Windows executable and Linux archive hashes and installed CLI flags also verified. |

[Current metadata](../../../backend/ingestion-phase16/validation/host-inspection.json), [Focused offline checks](../../../backend/ingestion-phase16/validation/local-checks.json), [Previous loopback evidence](../phase15/VALIDATION.md)

## Shortest path

Identify a genuinely separate existing storage and authority domain before provisioning anything. The owner can independently verify the free account now without changing the setup. If those gates pass, approve real certificate custody and validate the Windows-to-WSL path with the existing client. Approve the board and receipt-only credential separately. Use one supervised closed-loop attempt, and require real Node 1 GPRS, verified TLS, the exact authenticated 404, a matching server decision, zero writes, verified modem cleanup and independently confirmed public withdrawal.

The operating documents cover the full sequence. [Free account setup](FREE_TAILSCALE_ACCOUNT_SETUP.md), [Storage and custody audit](EXISTING_LAPTOP_STORAGE_AND_CUSTODY_AUDIT.md), [Real certificate and raw Funnel checklist](REAL_CERTIFICATE_AND_RAW_FUNNEL_CHECKLIST.md), [Node 1 prerequisites](NODE1_FIRST_PHYSICAL_TEST_PREREQUISITES.md), [Zero-cost blockers and fallbacks](ZERO_COST_BLOCKERS_AND_FALLBACKS.md), [Owner actions](OWNER_MANUAL_ACTIONS.md).

Phase 7 HMAC, pinned runtime, Phase 12 signed snapshot/provider controls, the isolated Phase 14 sketch and original `node003` firmware were preserved. Phase 16 used only local metadata, compiler artifact verification and focused offline configuration parsing. No installation, account change, public rule, certificate, operational key, flash or live Firebase activity occurred. Prior general modem connectivity and large regression suites were not repeated. [Exact files added](../../../backend/ingestion-phase16/validation/created-files.json), [Original-file preservation](../../../backend/ingestion-phase16/validation/preservation-report.json)
