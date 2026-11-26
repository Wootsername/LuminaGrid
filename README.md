# LuminaGrid — Smart Streetlight Monitoring & Fault Detection System

Web dashboard, trusted backend workers, secure cellular telemetry gateway, and qualified Node 1 firmware source for **LuminaGrid: An IoT-Based Smart Streetlight Monitoring and Fault Detection System via GSM Network for Local Government Units in Cebu City** (Capstone 2, University of Cebu – Main).

> **Checkpoint Scope (`codex/team-ready`):** This branch is the qualified team collaboration checkpoint for ongoing UI and backend development. Unfinished Node 2 commissioning (Phase 60) and offline-only Phase 62 firmware/worker experiments are intentionally excluded and preserved locally until physically qualified.

---

## Current System & Pilot Node Status

Do **not** treat all four pilot nodes or Phase 62 optimizations as production-operational:

| Component / Node | Current Status | Notes & Known Limitations |
|---|---|---|
| **Web Dashboard (Phase 61M UI)** | **Qualified (Frontend)** | Static HTML/CSS/JS dashboard with role-aware navigation, live map, fault/maintenance workflows, user/node management, system logs, and genuine CSV/PDF/DOCX energy report exports. **Frontend RBAC does not establish complete server-side authorization.** |
| **Backend Workers (`backend/`)** | **Qualified (Stable Production)** | Trusted `fault-worker.js` (with `super`/`electrician` notification role filtering preserved from `master`) and `energy-worker.js` with `effectiveEnergyPowerW` OFF-state noise suppression and uncommissioned/demo node isolation. Stable production workers remain active (unqualified Phase 62 candidate worker is excluded). |
| **Node 1 (`P-001`, `node001`, `sid=1`)** | **Previously Qualified — Sensor Investigation Active** | Completed earlier Phase 49/54/56/58C/59B secure BearSSL TLS 1.2 + HMAC telemetry and controlled SMS fault qualification. **However, current ACS712 zero-current stability and Phase 62 optimization remain under physical investigation.** |
| **Node 2 (`P-002`, `node002`, `sid=2`)** | **NOT Fully Commissioned** | Provisional firmware profile only (`benchVerified=false`); Phase 60 calibration and commissioning work is incomplete and excluded from this branch. |
| **Nodes 3 & 4 (`P-003`, `P-004`)** | **NOT Fully Commissioned** | Intentionally fail-closed (`#error`) in firmware until physical board inspection, unique credential provisioning, and independent multimeter calibration are completed. |
| **Node 5 (`P-005`, `sid=5`)** | **Demo Record Only** | Existing database/map demonstration record only; permanently rejected as physical hardware. |
| **Phase 62 Optimization** | **Offline-Tested Only (Excluded)** | Directional current sensing, upload transition gating, and two-reading restoration confirmation are offline-tested locally and **pending physical qualification**. Not included in this branch. |
| **Production Security Hardening** | **Pending** | Production Super Admin provisioning and hardened Firebase Realtime Database rules deployment remain pending. |

---

## Repository Structure

```text
luminagrid-dashboard/
├── index.html                           Login portal (Firebase Auth)
├── dashboard.html                       Live telemetry map, node inspector & KPIs
├── energy_data.html                     Energy monitoring workspace
├── energy-analytics.html                Energy analytics & CSV/PDF/DOCX exports
├── fault-records.html                   Fault history & resolution workflows
├── maintenance.html                     Maintenance logs & repair tracking
├── notifications.html                   Role-filtered fault & resolution alerts
├── node-management.html                 Streetlight node registration & configuration
├── user-management.html                 Electrician & Finance account management
├── system-logs.html                     Merged audit feed
├── super-admin.html                     Super Administrator provisioning panel
├── css/style.css                        Shared responsive stylesheet
├── js/                                  Frontend modules (data-service, utils, auth,
│                                        dashboard, energy-*, fault-records, maintenance,
│                                        node-*, notifications, profile, report-exporter,
│                                        engineering-preview, firebase-config, telemetry-time)
├── assets/                              UI logo and login background images
├── test/                                Frontend unit, RBAC compliance & browser smoke tests
├── backend/
│   ├── fault-worker.js                  Stable trusted fault lifecycle worker
│   ├── fault-service.js                 Fault classification & deployment status rules
│   ├── energy-worker.js                 Trusted interval kWh energy worker
│   ├── energy-service.js                Interval kWh integration & Manila day/month bucketing
│   ├── energy-diagnostics.js            Pure input validation & OFF-state noise filter
│   ├── firebase-admin.js                Credential-safe Firebase Admin SDK loader
│   ├── package.json / package-lock.json Production worker dependencies & test scripts
│   ├── test/                            Backend service & worker test suites
│   ├── ingestion-phase7/                HMAC-SHA256 protocol, replay protection, SQLite ledger,
│   │                                    durable admission engine & staging RTDB rules source
│   └── ingestion-phase22n/
│       ├── src/                         HTTPS telemetry ingress & bounded Node 1 WSS writer
│       ├── test/                        Offline gateway & native C++ firmware test harness
│       └── firmware/LuminaGrid_Phase22N_Standalone_Node/
│                                        Qualified Phase 49 ESP32 + SIM800L firmware source
├── docs/
│   ├── deployment/
│   │   ├── PILOT_NODES_2_3_4_CHECKLISTS.md  Sanitized multi-node commissioning guide
│   │   ├── phase49/                     Qualified Phase 49 binary, manifests & validation report
│   │   ├── phase56/ phase58/ phase58b/ phase58c/  Direct Phase 59B runtime module dependencies
│   │   └── phase59/                     Phase 59B Node 1 runtime, launchers, recovery & tests
│   └── security/phase6/
│       └── candidate-ingress-boundary.rules.json  Candidate RTDB rules (NOT deployed to prod)
├── START_LUMINAGRID.cmd                 Node 1 Phase 59B standalone launcher (Windows)
├── STOP_LUMINAGRID.cmd                  Node 1 Phase 59B safe stop & disarm launcher
├── CHECK_LUMINAGRID.cmd                 Node 1 Phase 59B read-only health check
├── firebase.json / .firebaserc          Sanitized Firebase Hosting config & project alias
├── .env.example                         Safe placeholder environment variable template
└── .gitignore                           Secret, credential, runtime & local-artifact exclusions
```

---

## Roles & Page Access (Phase 61M Frontend RBAC)

Role keys: `super` (Super Administrator), `admin` (Barangay/LGU Administrator), `electrician` (Maintenance Electrician), `finance` (Budget/Finance Officer).

| Page | `super` | `admin` | `electrician` | `finance` |
|---|---|---|---|---|
| `dashboard.html` | Yes | — | Yes | Map & status only |
| `energy_data.html` & `energy-analytics.html` | Yes | — | — | Yes |
| `notifications.html`, `fault-records.html`, `maintenance.html` | Yes | — | Yes | — |
| `node-management.html`, `user-management.html`, `system-logs.html` | Yes | Yes | — | — |
| `super-admin.html` | Yes | — | — | — |

> **Security Note:** Frontend RBAC in `js/utils.js` and `js/auth.js` governs UI navigation and session gating only. Complete server-side authorization requires deploying hardened Firebase Realtime Database rules and completing production Super Admin provisioning.

---

## Installation Requirements

- **Node.js `24.x`** and **npm** (Phase 59B Node 1 standalone runtime pins `v24.22.3`; backend unit/worker tests run on Node `24.x`).
- **Python 3** (optional, for serving the static frontend locally).
- **Local Chromium / Chrome / Edge** (optional, for browser smoke tests).
- **Arduino CLI / ESP32 Core `3.3.12` + `TinyGSM 0.12.0` + `ESP_SSLClient 3.1.3`** (only required if compiling firmware).

Install backend dependencies from the repository root:

```bash
npm ci --prefix backend
```

---

## Environment Variable Setup

Copy `.env.example` to a local untracked file (or export variables in your shell). **Never commit real credentials, service-account JSON files, HMAC keys, Cloudflare tokens, or phone numbers.**

```bash
cp .env.example backend/.env
```

Key placeholders (see `.env.example`):

- `FIREBASE_DATABASE_URL`: Target Firebase Realtime Database URL.
- `GOOGLE_APPLICATION_CREDENTIALS`: Path to a Firebase Admin service-account JSON stored **outside** the repository web root (or set `FIREBASE_SERVICE_ACCOUNT`).
- `FAULT_POLL_INTERVAL_MS` / `ENERGY_POLL_INTERVAL_MS`: Worker poll intervals (ms).
- `FAULT_DEBUG`: Set `1` for structured diagnostic logging (redacts secrets).
- `LUMINAGRID_TEST_BROWSER`: Optional Chromium/Chrome path for browser smoke tests.
- `LUMINAGRID_ALLOW_LIVE_NODE1_WRITES`: Keep unset / `0` during development; live ingestion remains disabled by default.

---

## Local Startup Instructions

### 1. Frontend (Static Web Dashboard)

Serve the repository root over `http://` (do not open HTML files via `file://`, as Firebase Auth requires a real origin):

```bash
python -m http.server 8080 --bind 127.0.0.1
```

Open `http://127.0.0.1:8080/index.html` in your browser.

### 2. Trusted Backend Workers (Requires Authorized Admin Credentials)

Run single-pass or watch-mode workers against a team-approved development/staging database:

```bash
# Single pass
npm run fault --prefix backend
npm run energy --prefix backend

# Watch mode
npm run fault:watch --prefix backend
npm run energy:watch --prefix backend
```

### 3. Node 1 Secure Telemetry Gateway (Staging / Read-Only by Default)

The Phase 59B Node 1 operator launchers (`CHECK_LUMINAGRID.cmd`, `START_LUMINAGRID.cmd`, `STOP_LUMINAGRID.cmd`) and `docs/deployment/phase59/STANDALONE-DEMO-GUIDE.md` require local machine-only credentials under `%LOCALAPPDATA%\LuminaGrid` and a physically connected Node 1 on `COM8`. They default to staging (`HTTP 403 staging_telemetry_disabled`) and never write to production Firebase without explicit operator authorization.

---

## Test Commands

All offline suites run without live Firebase credentials or hardware:

```bash
# 1. Core backend workers, services & frontend telemetry/UI tests
npm test --prefix backend

# 2. Phase 61M RBAC compliance & genuine CSV/PDF/DOCX report export tests
node --test test/phase61m-compliance.test.js

# 3. Engineering preview frontend tests
node --test test/dashboard-engineering-preview.test.js

# 4. Secure telemetry gateway (HMAC, replay protection, durable SQLite ledger)
node --test backend/ingestion-phase7/test/unit.test.cjs backend/ingestion-phase7/test/https.test.cjs
node --test backend/ingestion-phase22n/test/phase22a-offline.test.cjs

# 5. Phase 59B Node 1 runtime & bounded transport recovery tests
node --test docs/deployment/phase59/test-phase59-validation.cjs
# Note: test-phase59b-standalone.cjs additionally checks Windows host cloudflared,
# COM8, persistent Node v24.22.3, and the historical 38-file Phase 58B workstation manifest
# (which includes local-only logs/rollback artifacts excluded from this public repository).

# 6. Browser smoke tests (requires local Chromium/Chrome)
npm run test:browser --prefix backend
node --test test/dashboard-map-browser.test.js
```

---

## Safe Firebase Development & Database Rules Status

- `js/firebase-config.js` contains the public Firebase Web SDK project configuration for `luminagrid-cf8c4`. Use team-approved test accounts or the Firebase Emulator Suite when testing write actions.
- Never store Firebase Admin service-account JSON files inside the web root or commit them to Git.
- **Database Rules Deployment Status:**
  - `docs/security/phase6/candidate-ingress-boundary.rules.json` and `backend/ingestion-phase7/rules/staging-ingress.rules.json` are **candidate / staging rules source files ONLY — they are NOT deployed to production**.
  - Production Firebase Realtime Database rules hardening (aligned with the `super`/`admin`/`electrician`/`finance` role matrix and Finance Officer energy read paths) remains pending and must be qualified before rollout.
- Pushing to `codex/team-ready` does **not** trigger automatic production deployment (no `.github/workflows` auto-deploy pipeline is configured).

---

## Git Collaboration Workflow & Boundaries

1. **Branch from `codex/team-ready` using separate feature branches** for UI and backend work (e.g., `feat/ui-<topic>`, `feat/backend-<topic>`).
2. **Never force-push** and **never merge directly into `master`** without a pull request and team review.
3. **Protected Node 1 Core:** Do not casually modify qualified Node 1 transport (`backend/ingestion-phase22n/src/`), HMAC authentication and durable receipt reconciliation (`backend/ingestion-phase7/src/`), hardware calibration handling, or Phase 49 firmware (`backend/ingestion-phase22n/firmware/`).
4. **Backend Changes:** Legitimate improvements to `backend/fault-worker.js`, `backend/fault-service.js`, `backend/energy-worker.js`, and `backend/energy-service.js` are welcome, provided all backend, RBAC, and gateway regression tests pass before PR review.
5. **Pre-Commit Hygiene:** Always inspect `git status` and `git diff --staged`. Never commit `.env`, service-account JSONs, HMAC keys, phone numbers, NVS/flash dumps, serial logs, Firebase exports, or unfinished commissioning captures.

*Note on `docs/deployment/phase58b/release-manifest.json`:* That file records the historical Nov 24 Phase 58B Node 1 pilot integrity snapshot (prior to `master` commit `c350754`'s notification role filter in `backend/fault-worker.js`). The live Node 1 operator workstation preserves all frozen Phase 58B/59B runtime files locally.
