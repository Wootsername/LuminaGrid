# LuminaGrid Phase 17 decision and validation

**Recommend Option B: a separate, reversible laboratory-only physical authentication demonstration. The real test is still BLOCKED. Maximum new cost is PHP 0.**

| Option | Decision |
| --- | --- |
| A. Use existing NTFS USB for protected service | **Blocked.** The volume is read-write 9p inside WSL, has broad Windows root write allowances, and does not provide the separate ext4 device or demonstrated independent current-head custody required by Phase 12. Keep it as a candidate for offline signed recovery transport, after an authorized custody and restore drill. [USB audit and adaptation](USB_APPROVAL_AND_RECOVERY.md) |
| B. Reversible laboratory demonstration | **Recommended path.** Build and qualify a separate, bounded one-shot origin and ESP32 RAM-key artifact only after authorization. Prove actual CA/hostname-verified TLS and one HMAC-authenticated receipt over SIM800L for Node 1, with no Firebase or writable storage. Label the result lab-only. [Lab design](LAB_ONLY_NODE1_DESIGN.md) |
| C. Defer | Required if the owner cannot prove a reversible board restore, secure temporary custody, an eligible zero-cost account, an actual verified TLS path or a reliable teardown. |

## Exact remaining gates

The owner should verify the free account and existing SIM allowance, and review the approved production-app restoration path first. Only then authorize the separate artifact and localhost implementation, actual certificate and protected staging path, private one-use provisioning, and shutdown checks. Success requires a physically observed receipt and matching safe server event plus immediate externally verified withdrawal. [Ordered owner runbook](FREE_ROUTE_AND_OWNER_RUNBOOK.md)

## Evidence

| Validation | Result |
| --- | --- |
| USB, WSL and Windows relay status | **Read-only inspection complete.** One online NTFS USB with a WSL read-write 9p mount. Windows DACL has two broad write/modify allowances. Both Phase 12 ext4 mounts and the WSL 8443 listener are absent. The installed Windows Tailscale daemon reports no active local Funnel allowance. |
| Ed25519 approval tests | **6 passed.** Actual Phase 12 signature verifier with memory-only inputs, stale/damaged packages, expiry and disconnect. An intact old package/head pair can still have a valid signature. It was rejected by the independently supplied newest generation/digest in the recovery model. |
| One-shot receipt policy tests | **7 passed.** Actual Phase 7 HMAC and Phase 10 evaluator with volatile test data, exact authenticated miss, cross-node/wrong/expired/replayed input rejection, concurrent acceptance limit, and revocation or expiry while key lookup is pending. No HTTP server, SQLite or Firebase used in these tests. |
| Prior TLS evidence | Phase 14 pinned BearSSL certificate and byte-relay tests and Phase 15 WSL TLS 1.2 loopback validation are retained. They do not establish live public TLS, credentials or physical device authentication. |
| Real-world verification | USB custody, physical removal and restore, approved account status, real certificate and raw Windows daemon route, ESP32 provisioning/restore and SIM800L physical authentication all remain **NOT VERIFIED**. |

[Storage and relay inspection](../../../backend/ingestion-phase17/validation/storage-inspection.json), [Offline test counts](../../../backend/ingestion-phase17/validation/offline-results.json), [TAP output](../../../backend/ingestion-phase17/validation/offline.tap.txt), [Prior TLS integration](../phase15/VALIDATION.md)

Phase 17 changes are confined to the new documentation and synthetic validation directories. The protected launcher, prior firmware and original `node003` mapping are preserved. No disk, account, certificate, live credential, firmware or Firebase operation occurred. No services were purchased or deployed. [Original-file preservation](../../../backend/ingestion-phase17/validation/preservation-report.json), [Exact file manifest](../../../backend/ingestion-phase17/validation/created-files.json)
