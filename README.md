# LuminaGrid

**LuminaGrid: An IoT-Based Smart Streetlight Monitoring and Fault Detection System via GSM Network for Local Government Units in Cebu City**  
*University of Cebu – Main Campus | College of Computer Studies (BSIT Capstone 42)*

LuminaGrid monitors streetlight voltage, current, power consumption, ambient light (LDR), and real-time operational faults across barangay poles using ESP32 + SIM800L GSM/GPRS nodes, an authenticated Node.js ingestion and worker backend, Firebase Realtime Database & Authentication, and a role-based web operations dashboard.

---

## Quick Start for Windows (No Git or Terminal Required)

> **Internet requirement:** Installing Node.js packages (`npm ci`) requires internet access on first setup. **Demonstration Mode** then runs locally with synthetic data (no Firebase credentials or ESP32 hardware required). **Full Deployment Mode** requires internet access for Firebase and Cloudflare Tunnel.

1. **Download LuminaGrid v1.0.0** from the official GitHub Release:
   - **Release Page:** https://github.com/Wootsername/LuminaGrid/releases/tag/v1.0.0
   - **Direct Windows Package Download:** https://github.com/Wootsername/LuminaGrid/releases/download/v1.0.0/LuminaGrid-Windows.zip
   - *(Or extract `LuminaGrid-Source.zip` from the Capstone 42 submission media.)*
2. **Extract the ZIP file** to a folder such as `C:\LuminaGrid\`.
3. **Install Node.js 24 LTS** (`>= 24.14.0, < 25`) from [nodejs.org](https://nodejs.org/) if not already installed.
4. Double-click **`INSTALL_LUMINAGRID.cmd`** and choose:
   - **`[1] Demonstration Mode`** — instant local dashboard with isolated synthetic telemetry & fault simulation (recommended for panelists and evaluators).
   - **`[2] Full Deployment Mode`** — installs backend & ingestion dependencies from verified lockfiles for Firebase/Cloudflare/hardware operation.
5. Double-click **`CONFIGURE_LUMINAGRID.cmd`** to review or enter your configuration.
6. Double-click **`CHECK_LUMINAGRID.cmd`** to verify prerequisites and readiness.
7. Launch LuminaGrid:
   - **Demonstration Mode:** Double-click **`START_DEMO.cmd`** (stop cleanly with **`STOP_DEMO.cmd`**).
   - **Full Deployment Mode:** Commission calibrated hardware with **`CALIBRATE_LUMINAGRID.cmd`**, then launch using the production launchers (`START_EXHIBIT.cmd` / `START_LUMINAGRID.cmd`, stop with `STOP_EXHIBIT.cmd` / `STOP_LUMINAGRID.cmd`).

---

## Included Windows Launchers

| Launcher | Mode | Purpose |
|---|---|---|
| `INSTALL_LUMINAGRID.cmd` | All | Prerequisite check + lockfile-based dependency install (safe to rerun, standard user) |
| `CONFIGURE_LUMINAGRID.cmd` | All | Guided Demo or Full Deployment configuration (`.env` created from `.env.example`, never overwrites ledgers) |
| `CHECK_LUMINAGRID.cmd` | All | Read-only verification of Node.js, dependencies, core files, and active mode readiness |
| `START_DEMO.cmd` / `STOP_DEMO.cmd` | Demo | Start/stop isolated local Demonstration Mode (`http://127.0.0.1:8090`, simulated data only) |
| `UNINSTALL_LUMINAGRID.cmd` | All | Clean rollback of local demo state and optional `node_modules` (preserves `.env`, SQLite, and calibration) |
| `CALIBRATE_LUMINAGRID.cmd` | Full | Guided multimeter sensor calibration, verification, and HMAC-signed calibration registry |
| `START_BACKEND_API.cmd` / `STOP_BACKEND_API.cmd` | Full | Start/stop local Management REST API (`127.0.0.1:8787`) |
| `START_EXHIBIT.cmd` / `START_EXHIBIT_2NODE.cmd` / `STOP_EXHIBIT.cmd` / `CHECK_EXHIBIT.cmd` | Full | Controlled multi-node exhibit operation, health snapshot, and safe node disarming |
| `START_LUMINAGRID.cmd` / `STOP_LUMINAGRID.cmd` | Full | Production multi-node ingestion host, readiness check, and replay snapshot utility |

---

## System Architecture

```
[ESP32 + SIM800L Nodes] --(2G GPRS TLS 1.2 + HMAC-SHA256)--> [Cloudflare Named Tunnel]
        |                                                              |
   (Direct 2G SMS)                                          [Windows Ingestion Host :8443]
        v                                                    |   SQLite Receipt Ledger
[Electrician Phone]                                          |   Embedded Fault & Energy Workers
                                                             v
                                              [Firebase Realtime Database & Auth]
                                                             ^
                                                             |
                                 [Firebase Hosting Web Dashboard] <--> [Management API :8787]
```

### Supported User Roles (RBAC)

| Role | Default Page | Access Scope |
|---|---|---|
| **Super Administrator** (`super`) | `dashboard.html` | Full access to Dashboard, Energy, Notifications, Reports, History, Maintenance, Admin, System Logs, and Super Admin provisioning |
| **Barangay / LGU Administrator** (`admin`) | `user-management.html` | Node Management, User Management, and System Logs |
| **Maintenance Electrician** (`electrician`) | `dashboard.html` | Live Dashboard/Map, Notifications, Fault History, and Maintenance Records |
| **Budget / Finance Officer** (`finance`) | `dashboard.html` | Map/Status overview, Energy Data, and Energy Analytics Reports & Exports |

---

## Verified Functionality vs. Known Hardware Limitations

- **Verified:** Role-based web dashboard (12 pages), Leaflet live map, real-time status synchronization, priority fault banner (`Power Fault > Bulb Fault > Node Offline`), automatic Fault & Energy workers, CSV/PDF/DOCX exports, HMAC-SHA256 + replay-protected ingestion, SQLite receipt ledger with fail-closed proofs, guided multimeter calibration (`cal-node3-v7`, `cal-node4-v3`), and live 2-node GSM telemetry/SMS on **Nodes 3 and 4 (`P-003`, `P-004`)**.
- **Known Hardware/Firmware Limitations (Capstone 42 Prototype):**
  - **2 of 4 physical nodes active in final exhibit:** Node 1 (`P-001`) experienced a SIM800L UART `AT_TIMEOUT` hardware fault; Node 2 (`P-002`) was excluded/disarmed for the 2-node exhibit after intermittent modem/SIM issues.
  - **Single-zero relay-ON PCB offset (Bulb Fault):** Energizing the load relay on the Node 3/4 PCBs induces a `+42.7 mV` to `+54.1 mV` shift on the ACS712 channel, causing unloaded nighttime readings (`0.59–0.65 A`) to exceed the `0.50 A` Bulb Fault threshold under single-zero calibration. Power Fault (`< 3.0 V`), restoration, SMS, and loaded current accuracy (`≤ 0.50%` error) remain verified. A post-exhibit dual-zero calibration design is documented in `docs/deployment/phase60/POST-EXHIBIT-DUAL-ZERO-PLAN.md`.
  - **Indoor 2G cellular latency:** Concrete indoor venues can drop 2G GPRS TLS handshakes (`READ_TIMEOUT_0B`), requiring antenna positioning near open areas and automatic firmware retries.

---

## Running Automated Regression Tests

From the project root (no Firebase credentials required):

```powershell
npm ci --prefix backend
npm test --prefix backend
```

## Security Notice

Never commit `.env`, `serviceAccountKey.json`, Cloudflare Tunnel tokens, HMAC signing keys, calibration signing keys, or production `*.sqlite` receipt ledgers to GitHub. Keep all credentials in local gitignored files or outside the repository root.
