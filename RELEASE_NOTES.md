# LuminaGrid v1.0.0 — Capstone 42

**Release Name:** `LuminaGrid v1.0.0 — Capstone 42`  
**Project Title:** LuminaGrid: An IoT-Based Smart Streetlight Monitoring and Fault Detection System via GSM Network for Local Government Units in Cebu City  
**Institution:** University of Cebu – Main Campus, College of Computer Studies (BSIT Capstone 42)  
**Release Date:** December 22, 2026  

---

## Highlights

- **Beginner-Friendly Windows Installation (Zero Git or Terminal Required):** Double-click `INSTALL_LUMINAGRID.cmd` → `CONFIGURE_LUMINAGRID.cmd` → `CHECK_LUMINAGRID.cmd` → `START_DEMO.cmd` (or production launchers for Full Deployment Mode).
- **Two Isolated Installation Modes:**
  - **Mode A — Isolated Demonstration Mode (`START_DEMO.cmd` / `STOP_DEMO.cmd`):** Runs locally at `http://127.0.0.1:8090` with an unmistakable amber `SIMULATED DEMO` banner, role switcher (`Super Administrator`, `LGU Administrator`, `Maintenance Electrician`, `Budget/Finance Officer`), and interactive fault simulation (`Power Fault`, `Bulb Fault`, `Node Offline`, `Restore All`) — zero ESP32 hardware, zero Firebase credentials, and zero production database access required.
  - **Mode B — Full Deployment Mode:** Lockfile-verified Node.js 24 backend (`firebase-admin ^12.7.0`), Management REST API (`127.0.0.1:8787`), Cloudflare Named Tunnel HTTPS ingress (`:8443`), fail-closed SQLite receipt ledger with HMAC-SHA256 + replay protection, embedded Fault & Energy Workers, and guided multimeter calibration (`CALIBRATE_LUMINAGRID.cmd`).
- **Role-Based Web Operations Dashboard (12 Pages):** Interactive Barangay Guadalupe Leaflet map, live KPI counters, synchronized `Working / Faulty / Offline` markers & badges, priority fault banner (`Power Fault > Bulb Fault > Node Offline`), Notifications, Fault History, Maintenance Records, Energy Data & Analytics with CSV/PDF/DOCX exports, Node Management, User Management, System Logs, and Super Admin provisioning.
- **Complete Documentation:** Professional `Installation Guide.pdf` and `User Manual.pdf` with real UI screenshots across all four roles.

---

## Release Assets

| Asset | Purpose |
|---|---|
| `LuminaGrid-Windows.zip` | Ready-to-extract Windows release package with guided `.cmd` launchers, isolated Demonstration Mode, backend/frontend source, firmware, lockfiles, and `RELEASE_NOTES.md` |
| `LuminaGrid-Source.zip` | Clean, secret-scanned source code archive matching the Capstone 42 submission package |
| `Installation Guide.pdf` | 20-section Windows installation, Firebase/Cloudflare setup, ESP32/SIM800L provisioning, and troubleshooting guide |
| `User Manual.pdf` | 15-section role-based operations manual covering all four supported user roles |
| `SHA256SUMS.txt` | SHA-256 integrity checksums for all release assets |

Verify downloads in PowerShell:
```powershell
Get-FileHash .\LuminaGrid-Windows.zip -Algorithm SHA256
Get-Content .\SHA256SUMS.txt
```

---

## Installation Requirements

- **OS:** Windows 10 (Build 19041+) or Windows 11 (64-bit)
- **Runtime:** Node.js 24 LTS (`>= 24.14.0, < 25`) from [nodejs.org](https://nodejs.org/)
- **Privileges:** Standard user account (Administrator is **not** required; Windows Services/Scheduled Tasks are never modified without explicit approval)
- **Network:** Internet required on first setup for `npm ci` dependency download and in Full Deployment Mode for Firebase/Cloudflare. Demonstration Mode operates locally once dependencies are installed.
- **Git:** Optional (not required when downloading GitHub Release ZIPs).

---

## Known Prototype Hardware & Firmware Limitations (Honest Disclosure)

1. **Physical Node Commissioning Scope (December 2026 Exhibit):** Nodes 3 (`P-003`, `cal-node3-v7`, 0.50% V / 0.31% I error) and 4 (`P-004`, `cal-node4-v3`, 0.42% V / 0.00% I error) were independently calibrated and verified on live GSM telemetry, Power Fault, restoration, SMS, and energy accounting. Node 1 (`P-001`, `cal-node1-v3`) encountered a SIM800L UART `AT_TIMEOUT` hardware issue, and Node 2 (`P-002`, `cal-node2-v3`) was excluded/disarmed for the 2-node exhibit.
2. **Single-Zero Relay-ON PCB Offset Affecting Bulb Fault Detection:** On the assembled Node 3 and Node 4 PCBs, energizing the load relay shifts `GPIO35` upward by `+42.7 mV` to `+54.1 mV` with the bulb disconnected, yielding `0.59–0.65 A` unloaded under single-zero calibration (above the `0.50 A` Bulb Fault threshold). Power Fault (`< 3.0 V`), restoration, SMS delivery, and loaded current accuracy (`<= 0.50%` error) remain verified. A post-exhibit dual-zero calibration design is documented in `docs/deployment/phase60/POST-EXHIBIT-DUAL-ZERO-PLAN.md`.
3. **Indoor 2G Cellular Signal Attenuation:** Reinforced concrete venues can intermittently drop 2G GPRS TLS handshakes (`READ_TIMEOUT_0B`); upright antenna placement near open areas improves throughput, and firmware retries automatically.

---

## Security & Privacy Notice

- Zero Firebase service accounts, `.env` files, HMAC keys, calibration signing keys, Cloudflare tunnel tokens, production SQLite ledgers, or real personal phone numbers are included in this release.
- Demonstration Mode uses synthetic `@demo.luminagrid.local` accounts and synthetic `0900000000x` placeholder numbers strictly in memory on `127.0.0.1:8090`.
