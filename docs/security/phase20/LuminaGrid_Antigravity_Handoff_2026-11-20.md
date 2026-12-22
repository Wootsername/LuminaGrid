# LuminaGrid — Evidence-Based Handoff for Antigravity IDE

**Snapshot:** 2026-11-20 (Asia/Manila)  
**Purpose:** Transfer the current project state, progress, constraints, and next permitted steps from the Codex/ChatGPT work to Antigravity IDE, without inventing implementation or test evidence.  
**Evidence basis:** Owner-supplied Codex reports and screenshots in this conversation, supplemented by the older project memory/technical-reference exports. Results reported by Codex are **reported evidence**, not independent re-execution by this handoff author.  
**Critical:** This handoff is newer than the 2026-11-08 and 2026-11-16 project-memory snapshots. Do not let those older documents override confirmed Phase 18–20G findings. Inspect the actual current working tree before any change.

## 1. Project purpose and non-negotiable constraints

LuminaGrid is a four-node **pilot goal** for IoT streetlight monitoring and fault detection. It uses ESP32 + SIM800L GPRS on the physical nodes, a Node.js backend, Firebase Realtime Database, and a browser dashboard. Full four-node end-to-end live deployment is **NOT VERIFIED**.

- **New expenditure ceiling: PHP ₱0.** No paid domain, VPS, hosting, subscription, SIM-data top-up, or hardware purchases. Existing Tailscale Personal Free plan was owner-confirmed; this is not a blanket guarantee about future carrier data costs.
- **Physical Node 1 firmware upload: BLOCKED.** Physical firmware restoration, rollback under hardware faults, settings retention following trial, and true running OTA slot are not independently proven. Do not suggest reflashing merely because verified private backups exist.
- **Production Firebase writes/rules/configuration: NOT AUTHORIZED.** Firebase staging project and authenticated end-to-end writing remain unverified; do not write to any actual database without explicit staged authorization.
- **Public Tailscale Funnel route: NOT AUTHORIZED.** Funnel *eligibility* was temporarily granted; no public route was activated. Owner requested and authorized removal of that temporary permission, but **removal completion has NOT been reported**. See §5.
- Do not access COM8, reset hardware, erase/write flash, modify eFuses, enable Funnel/Serve, issue new certs, rotate/print secrets, or alter security policy without action-specific owner approval.
- Keep raw firmware reads, hashes, TLS private keys, machine FQDN, current tailnet IP, HMAC keys, credentials, and unredacted logs **private**. Do not paste them into AI chats, Git, OneDrive, or shared project outputs.
- Explicitly distinguish **VERIFIED / INFERRED / NOT VERIFIED / BLOCKED** and **offline simulation vs physical/on-target vs public-network vs production**.

## 2. Overall progression — latest evidence

| Milestone | Most reliable current result | Status |
|---|---|---|
| 1. ESP32/SIM800L cellular and Firebase TLS transport | Earlier physical Phase 4/5 CA + hostname-verified TLS; actual Firebase hostname returned expected unauthenticated **HTTP 401**, with no Firebase writes | **VERIFIED for connectivity only** |
| 2. HMAC-authenticated ingestion design | Phase 7 signed canonical requests, durable SQLite ledger/nonce/outbox/receipts; emulator/local tests. The lab receipt origin is deliberately separate and read-only | **Locally tested; not deployed** |
| 3. Isolated Phase 18 receipt endpoint | One-shot HMAC and authorized `404 receipt_not_found`, no SQLite/Firebase/telemetry/heartbeat writes | **Locally tested** |
| 4. Node 1 identity and flash backup (Phase 20A/B) | ESP32-D0WD-V3 rev 3.1; 4,194,304-byte SPI flash; two complete same-session private reads with matching SHA-256; normal old diagnostic app boot confirmed afterwards | **VERIFIED via reports/owner observations** |
| 5. Board-matched isolated firmware and recovery modeling (20C/D) | 384,352-byte app-only, actual dual-OTA layout matched; image validation passed; 10/10 simulated recoveries; 11/11 timing tests. Original running slot remains inferred | **Offline qualified; physical recovery NOT VERIFIED** |
| 6. Isolated HTTPS origin on dedicated WSL (20E/F) | `LuminaGrid-ReceiptLab` isolated distro, restricted service account, TLS custody, synthetic authenticated receipt and localhost connectivity passed with tested confinement | **VERIFIED for tested local environment** |
| 7. Genuine HTTPS certificate & localhost TLS (20F) | `receipt-lab` exact-name Tailscale certificate issued; private WSL ext4 custody; genuine TLS 1.2 from Windows and WSL passed including negative identity cases; disarmed GET returned `404 contract_rejected`; no public route | **VERIFIED locally** |
| 8. Phase 20G Funnel policy compatibility | Single-device `nodeAttrs` grant successfully saved and effective TCP 443 eligibility observed, with both Serve/Funnel route configs empty. Owner authorized grant removal; removal result **not yet supplied** | **Removal verification PENDING** |
| 9. External public HTTPS TLS | Disarmed outside-tailnet test prepared, but route not authorized and no test ran | **NOT VERIFIED** |
| 10. Physical Node 1 HMAC receipt | Requires on-target firmware/recovery clearance and real route; no physical HMAC receipt run | **BLOCKED / NOT VERIFIED** |
| 11. Backend-to-Firebase authenticated staging write | Secure Firebase auth/write transport, staging rules/identity, durability and live writes still require validation. Existing Phase 7 `auth=` query parameter approach violates project no-token-in-URL policy | **BLOCKED / NOT VERIFIED** |
| 12. Production/four-node dashboard integration | Four-node pilot is the goal; production ingest and end-to-end dashboard/worker synchronization not established | **NOT VERIFIED** |

## 3. Physical Node 1 and exact firmware-recovery facts

- Owner identified photo as **the same Node 1 board**, not a spare. **No matching spare is established.** COM8 is the verified CP210x USB serial connection.
- Physical chip: **ESP32-D0WD-V3, revision v3.1**; SPI flash **4 MiB = 4,194,304 bytes**; manufacturer `0x68`, device `0x4016` from read-only esptool 5.3.1 `flash-id`.
- Read-only eFuse summary: flash encryption disabled, Secure Boot V1/V2 disabled, UART-download disable fuse clear, checked download restrictions clear, no programmed secure-version minimum. Firmware anti-rollback policy is **not independently verified**.
- Phase 20B: historical Capture A and two newer private full-flash images. New pair read in the **same uninterrupted ROM session**, both `4,194,304` bytes, SHA-256 identical, private ACLs passed. Owner observed normal `SPI_FAST_FLASH_BOOT` and existing SIM800L prompt after capture. This verifies capture consistency, **not restoration**.
- Captured partition layout: table at `0x8000`; NVS `[0x9000,0xE000)` 20 KiB; OTA selector sectors `[0xE000,0xF000)` and `[0xF000,0x10000)`; `ota_0` `[0x10000,0x150000)`; `ota_1` `[0x150000,0x290000)`; SPIFFS `[0x290000,0x3F0000)`; core dump `[0x3F0000,0x400000)`. **No factory slot.** Each OTA slot 1,310,720 bytes.
- The installed bootloader matched the packaged vendor binary offline; `ota_0` app checksum/digest passed; `ota_1` has historical programmed bytes but no valid app header. Active slot **INFERRED** to be `ota_0`, not proven by runtime evidence. OTA selector writes, corruption, and a hung trial may prevent automatic rollback; original settings must be preserved.
- Phase 20C app-only binary **384,352 bytes**, ESP32 v3.1 min / 4MB DIO 80MHz, image checksum/digest passed; free OTA slot headroom 926,368 bytes. Pinned ESP-IDF 5.5.5, Arduino-ESP32 3.3.12, Xtensa GCC 14.2.0; TinyGSM 0.12.0 and patched ESP_SSLClient 3.1.3. Isolated startup omitted stock Arduino NVS-init/erase and OTA-ack paths. This was **offline** validation, not a physical flash trial. On-target heap/stack/TLS load remain unknown.
- Phase 20D Path B: **do not upload** until a physically credible recovery demonstration (ideally on an already-owned sufficiently matching spare), independent running-slot evidence, scoped fresh baseline and settings retention, and an owner-reviewed write/rollback plan. No spare has been confirmed. Do not invent one.
- The currently booting diagnostic displays an operator `POWER_CYCLED` prompt. Observing it confirms app startup only; do not enter this value or rerun tests unnecessarily.
- Historical original `LuminaGrid_Firebase_Test.ino` source was reused and contains `node003` / sid `"3"`; owner explains this was legitimate source reuse to add Node 3. **Actual physical test target is Node 1 `node001`, sid `"1"`, numeric streetlight ID 1.** Never silently rewrite source or claim that the photo shows another node.

## 4. Backend, genuine TLS, and Firebase contract

### Communication design

`ESP32 + SIM800L` → cellular TCP 443 → **ESP32-managed TLS 1.2** (CA/hostname/SNI verified; no insecure fallback or modem SSL) → temporary Tailscale **raw TCP** Funnel forwarding → isolated Node.js HMAC receipt origin (later durable ingestion backend) → **future separately authenticated Firebase RTDB** → web dashboard/workers.

**Receipt-only proof** deliberately does **not** write to Firebase. Its positive evidence is one signed request to `POST /v1/device/telemetry`, matching authenticated `HTTP 404 receipt_not_found` and exactly one `authenticated_receipt_not_found` server event. An unsigned disarmed `GET /_phase20f` / `/_phase20g_tls` returning `HTTP 404 contract_rejected` is a *different* TLS-readiness test, not HMAC authentication. Wrong HTTP Host returns `421 host_not_allowed`.

### Phase 20F environment

- Tailscale Windows client version **1.104.7**; machine name **`receipt-lab`**, full MagicDNS suffix kept private. HTTPS Certificates enabled, exact hostname eligible.
- Genuine Tailscale-exported Let's Encrypt EC certificate chain validated to independently pinned **ISRG Root X1**. PH-time validity **2026-11-20 01:39:25 through 2027-02-18 01:39:24**; manual renewal review **2027-01-19**. Full hostname was published in Certificate Transparency. No new certificate issuance without separate approval.
- Windows protected staging `%LOCALAPPDATA%\LuminaGrid\Phase20F\TlsCustody`; original Windows plaintext private-key export was removed after private WSL transfer. Actual key/chain/root stored on dedicated WSL ext4 at `/etc/luminagrid-ram-lab/tls`, root-owned 0440, directory 0750, dedicated group. **Do not open, copy to repo, or display key.**
- Separate WSL 2 distro **`LuminaGrid-ReceiptLab`** (Canonical Ubuntu 24.04.5), distinct from regular Ubuntu. Its `luminagrid-ram-lab` nonroot service identity has locked login, no sudo, no supplementary groups. The tested service had mount isolation, no caps/no-new-privileges, seccomp, Landlock, no core dumps; Windows drives/interoperability denied in *tested service context*. **This is not isolation from privileged Windows or the shared WSL kernel.**
- Pin **Node.js 24.22.3** for the origin. Socket `127.0.0.1:8443` only; Windows-to-WSL localhost TLS 1.2 verified. Genuine-chain positive and negative tests passed, and all listeners closed. Synthetic single HMAC receipt passed in the actual confined runtime. No persistent writes.
- Tailscale **Serve** and **Funnel** route configs were **EMPTY** in all latest reports. No public TLS or carrier route has been exercised.
- Proposed eventual *separately authorized* raw-TCP route:
  `tailscale funnel --tcp=443 tcp://127.0.0.1:8443`
  and withdrawal:
  `tailscale funnel --tcp=443 tcp://127.0.0.1:8443 off`
  This is **reference only; DO NOT RUN** absent explicit authorization. Do **not** switch to `--https=443`, TLS-terminated TCP, PROXY protocol, or unverified security bypass.

### Device data and Firebase

- Telemetry path: `sensor_reading/{sid}/{reading_id}` with exact **eight stored fields**: `current`, `voltage`, `ambient_light`, `power_consumption`, `light_status`, `timestamp`, `reading_id`, `streetlight_id`. `power_consumption` = **instantaneous watts**, not kWh. `ambient_light` = digital 0/1. UTC ISO timestamps. Heartbeat at `streetlight/{sid}/last_seen`.
- Fault worker freshness is documented at ~90 seconds; energy gap handling at ~60 seconds. Keep existing workers and data contract unchanged unless explicitly scoped.
- Phase 7 production-oriented ingestion architecture uses device-specific HMAC-SHA256 with canonical method/path/audience/device/key version/timestamp/nonce/request ID/body hash, SQLite WAL ledger/idempotency/outbox and receipts, restricted Firebase REST adapter. A writable ledger startup SQLite_BUSY/SQLITE_BUSY_RECOVERY issue was identified (Phase 13). Receipt-only lab is separate and has no writers.
- **Firebase live staging project, approved Rules/IAM, backend ordinary-user auth token renewal, and secure no-token-in-URL Firebase transport remain NOT VERIFIED.** Do not imply real Firebase telemetry was written because earlier Firebase hostname returned an unauthenticated 401.
- Phase 18/19 physical proof uses one-shot volatile RAM-only HMAC grant, one signed request, no retries, receipt-only result; public route and real grant not yet authorized. Preserve device mapping `node001` / `"1"`.

## 5. Exact most recent Phase 20G state — DON'T CONFUSE ELIGIBILITY WITH EXPOSURE

**Last owner report before this handoff:**

1. Saved complete Tailscale HuJSON was examined: active `grants` and `ssh`, no prior active `nodeAttrs` Funnel rule.
2. A **single-device** temporary rule targeting `receipt-lab`'s current literal Tailscale IPv4 was previewed, then **saved** after owner authorization. Existing grants, SSH, comments, and unrelated policy entries were reportedly preserved.
3. The Windows client verified effective Funnel eligibility for **TCP 443**.
4. **Serve and Funnel routing configurations remained empty**. There was **no public route** and no running listener.
5. Owner **requested immediate removal** and was provided an explicit **policy-rule removal authorization** in the prior conversation.
6. **NO subsequent Codex/owner result confirming removal has been received.** The temporary grant may still exist. Its effective removal and empty routing status are **NOT VERIFIED after that removal instruction**.

**Immediate next action (READ-ONLY):** Inspect latest saved policy and current effective `funnel` eligibility on `receipt-lab`; inspect `tailscale serve status` and `tailscale funnel status`. Report one of:
- `RULE_REMOVED_VERIFIED`: exact temporary rule absent, effective TCP443 eligibility gone, both routes empty;
- `RULE_STILL_PRESENT`: exact temporary rule still there; do not activate route; prepare precise minimal removal of that rule from latest policy, preserving concurrent edits, and request owner authorization to execute with Antigravity;
- `INCONCLUSIVE`: evidence insufficient; no configuration change.

Do **not** claim the grant is removed until post-removal readback and client eligibility verify it. Do not erase policy sections broadly, delete unrelated `nodeAttrs`, or modify ACLs/SSH rules. Owner's earlier authorization for removal is recorded, but obtain a fresh tool-specific go-ahead if Antigravity would edit the live policy.

**Proposed (NOT APPROVED) public test:** Nov 21, 2026, **19:00:00–19:03:30 Manila**; disarmed origin, externally controlled verifier, exactly one unsigned GET over real validated TLS, strict hard stop and route withdrawal. Funnel DNS can take up to 10 minutes, so this short window may yield **NOT VERIFIED**. Public route activation, permission re-grant, and external test require new explicit authorizations. Do not assume the tentative date was executed or is still suitable.

## 6. What Antigravity IDE must do / must never do

**Source hierarchy:** Current local working tree and verified owner records → phase reports → this handoff → older exported memory. Never silently choose between conflicting sources; flag discrepancy. Some paths in reports are Windows local paths which Antigravity may or may not have; check presence instead of pretending to have opened them. Do not rewrite older memory as if it were the latest state.

**First-session checklist (READ-ONLY):**
1. Inspect the existing repository and `git status --short`, current branch, and exact available files. Do not reset, clean, commit, or rewrite user changes.
2. Inspect actual recent reports in `docs/security/phase20/`, especially `PHASE20_INVENTORY_REPORT.md`, `PRIVATE_BACKUP_AND_RESTORATION.md`, `PHASE20C_COMPATIBILITY_REPORT.md`, `PHASE20D_READINESS_REPORT.md`, `PHASE20E_LOCAL_PREFLIGHT_REPORT.md`, and Phase 20F/20G reports **if they actually exist**. Relevant code is under `backend/ingestion-phase7/`, `backend/ingestion-phase10/`, `backend/ingestion-phase18/`, `backend/ingestion-phase19/`, `backend/ingestion-phase20/` (verify names/locations, do not invent files).
3. Check real temporary Funnel permission/removal state as described above; do not start Funnel or modify policies without approval.
4. Present evidence table with 4 categories **VERIFIED / INFERRED / NOT VERIFIED / BLOCKED** and distinguish historic user-reported results from tests actually run in Antigravity.
5. Present **LuminaGrid Progress Tracker on EVERY update**: previous milestone, newly verified milestone, current blocker, next authorized task, next unapproved task, and budget status.
6. For code changes, propose the **smallest isolated diff**, list files to touch and expected test command, get approval, then execute; preserve dependency pins, Firebase schema, Node1 identity, and production files. Never claim a pass without exact observed output.
7. Keep any scan/test entirely offline/local and free until independently authorized otherwise. If no live access to owner Windows environment, state that and ask the owner to paste sanitized status instead of pretending a command executed.

**Forbidden unless separately authorized:** COM8/hardware access, flashes/eFuse, real Firebase writes/rules/deployments, Funnel/Serve route or broad tailnet policy changes, real key generation/rotation/exposure, copying private flash or cert material, restarting Ubuntu, paid services, weakening TLS/custody, or inventing devices/test reports.

## 7. Exact next task prompt for Antigravity IDE

> You are inheriting LuminaGrid after Codex usage was exhausted. Read `LuminaGrid_Antigravity_Handoff_2026-11-20.md` in full and the current local phase reports before proposing changes. Do **not** assume anything is implemented, tested, deployed, or executed just because a report proposes it. Preserve all existing files and show `git status` first.
>
> **Immediate task: Phase 20G Funnel policy cleanup verification, READ-ONLY ONLY.** The owner previously authorized removing a saved temporary single-device `funnel` nodeAttrs grant for `receipt-lab`, but we have not received evidence that removal occurred. Verify the saved policy and effective Funnel TCP443 permission if authorized read-only access exists. Recheck Serve and Funnel status. If the grant is still active, prepare an exact minimal removal diff against the current saved policy, preserving all unrelated edits; **do not save it without my fresh approval**. If access is unavailable, provide a short owner-run checklist and mark NOT VERIFIED. Never activate Funnel.
>
> Show the LuminaGrid progression and preserve the separate hardware and Firebase blockers. No new costs, no COM8, no firmware write, no real Firebase, no public listener, no certificate issuance, no secret disclosure. Return only evidence-based status, files inspected, outstanding approvals, and one next safe action.

## 8. Handoff completion criteria

- The receiving IDE explicitly acknowledges that it is **not** Codex's tool state and must inspect local evidence itself.
- It correctly states **Funnel eligibility had been granted but removal is unverified**; route exposure was never authorized.
- It states two-copy firmware capture **VERIFIED**, restoration **NOT VERIFIED**, physical Node 1 upload **BLOCKED**.
- It states genuine localhost TLS **VERIFIED**, public TLS **NOT VERIFIED**, Firebase staged writes **NOT VERIFIED**.
- It refuses to create files, change policy, open public routes, or flash hardware without new scope approval.
- It provides the requested progress tracker on each subsequent update.

**End of snapshot — 2026-11-20.**
