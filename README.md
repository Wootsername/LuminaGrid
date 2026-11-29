~# LuminaGrid — Web Dashboard

Web-based monitoring dashboard for **LuminaGrid: An IoT-Based Smart Streetlight
Monitoring and Fault Detection System via GSM Network for Local Government
Units in Cebu City** (Capstone 2, University of Cebu – Main).

The static dashboard uses Firebase Authentication and Realtime Database through
`js/data-service.js`. Trusted Node.js workers handle automatic faults and interval
energy accounting. The dashboard shows worker-owned operational status alongside
device heartbeat and sensor data.

## Folder structure

```
luminagrid-dashboard/
├── index.html               Secured Login Portal
├── dashboard.html            Interactive Telemetry Dashboard / Main Map View
├── energy-analytics.html     Energy Analytics Workspace (Super, Finance)
├── energy_data.html          Energy Data View (Super, Finance)
├── fault-records.html        Fault History & Resolve (Super, Electrician)
├── maintenance.html          Maintenance Management (Super, Electrician)
├── node-management.html      Register / configure monitoring nodes (Super, Admin)
├── super-admin.html          Super Administrator entry (passphrase + Firebase sign in)
├── super-admin-dashboard.html Super Administrator Control Panel (all modules)
├── system-logs.html          Combined audit feed (Super, Admin)
├── user-management.html      Manage all user accounts (Super, Admin)
│
├── css/
│   └── style.css              shared styling for every module card and layout
│
├── js/
│   ├── firebase-config.js     Firebase project config (active — wired in)
│   ├── data-service.js         ★ single data-access layer — every page calls this
│   ├── utils.js                requireRole(), role labels, user chip, logout, date formatting
│   ├── auth.js                 login only — no self-registration (see below)
│   ├── dashboard.js
│   ├── energy-analytics.js
│   ├── energy-data.js
│   ├── fault-records.js
│   ├── maintenance.js
│   ├── node-management.js
│   ├── notifications.js
│   ├── profile.js
│   ├── super-admin.js          Super Admin passphrase gate + Firebase sign in
│   ├── super-admin-dashboard.js Super Admin panel: create/deactivate users, user list
│   ├── system-logs.js
│   └── user-management.js
│
└── assets/icons/               (empty — favicon, map pin icons, etc.)
```

## Why no register.html

Per the confirmed Use Case Diagrams, there's no self-service sign-up for any role:

- The **Super Administrator** (dev team, accessed via `super-admin.html`) creates accounts for all roles
  (Super, Administrator, Electrician, Finance) through the Super Administrator Control Panel.
- That **Administrator** then creates **Maintenance Electrician** and **Budget/Finance Officer**
  accounts in `user-management.html`.

## Super Administrator access

Super Administrator entry is a two-step gate on `super-admin.html`:

1. **Developer passphrase** — an extra security step before the sign-in form appears. Change
   `SUPER_ADMIN_PASSPHRASE` in `js/super-admin.js` before deployment.
2. **Firebase Authentication** — sign in with a Super Administrator email/password. The profile's
   `role` must be exactly `"super"` and status `"Active"`.

After sign in, you land on `super-admin-dashboard.html`, which exposes all 24 module-points:
Dashboard, Energy Data, Energy Analytics, Fault Records, Maintenance, Notifications, Node
Management, System Logs, and User Management (account create/deactivate for all roles).

## Roles enforced by `requireRole()` (in `utils.js`)

Role keys: `super` = Super Administrator, `admin` = Barangay/LGU Administrator,
`electrician` = Maintenance Electrician, `finance` = Budget/Finance Officer.

| Page | super | admin | electrician | finance |
|---|---|---|---|---|
| dashboard.html | ✔ | — | ✔ | ✔ (map status + node details only; no sensor readings) |
| energy-analytics.html | ✔ | — | — | ✔ |
| energy_data.html | ✔ | — | — | ✔ |
| fault-records.html | ✔ | — | ✔ | — |
| maintenance.html | ✔ | — | ✔ | — |
| notifications.html | ✔ | — | ✔ | — |
| node-management.html | ✔ | ✔ | — | — |
| system-logs.html | ✔ | ✔ | — | — |
| user-management.html | ✔ | ✔ | — | — |
| super-admin-dashboard.html | ✔ | — | — | — |

The nav bar itself also hides links a role can't use (`data-roles` attribute
on each `<a>`, checked by `gateNavByRole()` in `utils.js`, which every page
loads).

## Data model (Firebase Realtime Database)

Object-keyed by ID, matching the confirmed ERD field names exactly
(`fault_id`, `detected_at`, `resolved_at`, `description`, `severity`,
`ambient_light`, `power_consumption`, `light_status`, `repair_date`,
`repair_status`, `remarks`, `barangay`):

```
user/{user_id}                           first_name, last_name, email, role, contact_number, created_at
streetlight/{streetlight_id}             pole_number, barangay, latitude, longitude, installation_date, status
sensor_reading/{streetlight_id}/{reading_id}    current, voltage, ambient_light, power_consumption, light_status, timestamp
fault_report/{fault_id}                  streetlight_id, reading_id, fault_type, description, severity, status, detected_at, resolved_at
maintenance_record/{maintenance_id}      fault_id, user_id, repair_date, repair_status, remarks
notification/{notification_id}           fault_id, user_id, notification_type, status, sent_at
system_config                            energy_rate_per_kwh, thresholds, LDR dusk/dawn, heartbeat_timeout_minutes
energy_monthly/{YYYY-MM}                 month, total_kwh, cost
```

Sign in with a Firebase Authentication account and role assigned by the project owner.

## Running it locally

Static site, no build step. From inside this folder:

```
python -m http.server 8080 --bind 127.0.0.1
```

Then open `http://localhost:8080`. (Must be served over `http://`, not
opened as `file://` — the Firebase SDK needs a real origin.) The checked-in web
configuration points to the project database. Use team-approved test Firebase
configuration and accounts when testing actions that write data. Keep Admin
credentials outside the web root. For shared hosting, publish only the HTML,
`js/`, `css/`, and `assets/` files.

## Development checks

Run from the repository root with Node.js and npm. The suites use local fixtures
and Firebase doubles and run without Firebase credentials.

```text
npm ci --prefix backend
npm test --prefix backend
npm run test:browser --prefix backend
```

The browser smoke test uses local Chromium. Set `LUMINAGRID_TEST_BROWSER` to its
executable path if needed. Review `git status` before committing and keep
credentials, device captures, and local experiments out of shared branches.

## What's real vs. what's stubbed

**Working now, against Firebase Realtime Database + Authentication:**
login (Email/Password, role-based redirect), live map with status-colored
markers and node popups, KPI counters, fault alerts, resolving faults,
energy charts + CSV export, user account management, full fault history,
and a merged system-log feed.

**Node registration:** writes the registered node and its coordinates to
Firebase. The dashboard reads telemetry and automatic fault status from Firebase.

**Known simplifications, flagged in code comments:**
- `DataService.addUser()` creates the Firebase Auth credential through a
  secondary "UserCreator" Firebase app instance — a client-side prototype
  convenience; an admin-only server boundary would need the Admin SDK /
  Cloud Functions.
- Energy totals come from the trusted worker interval aggregates. Offline
  checks do not exercise the live worker deployment.
- `SUPER_ADMIN_PASSPHRASE` in `js/super-admin.js` is hardcoded for prototype
  use — change it before deployment.

## Next steps

1. Verify the deployed Firebase Realtime Database rules against the team role
   and write-access requirements before deployment. Rules must recognize the
   four role keys (`super`, `admin`, `electrician`, `finance`).
2. Replace the placeholder map center in `dashboard.js` with the real GPS
   coordinates of the four installed nodes.
3. Create the first Super Administrator account: add a Firebase Auth user with
   role `"super"` in `/user` and `/authz`, then sign in via `super-admin.html`.
4. Decide whether `super-admin.html`'s other Use Case items (deploy
   firmware, configure DB/backend settings, monitor system health) need
   actual UI, or stay as manual dev-team tasks — flagged as an open
   assumption in the page itself.
