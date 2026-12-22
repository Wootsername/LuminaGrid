# LuminaGrid Always-On 24/7 Linux / Cloud Deployment Package

Complete zero-secrets blueprint for migrating the LuminaGrid Node.js backend (`luminagrid-ingestion`, `luminagrid-api`, `luminagrid-fault-worker`, `luminagrid-energy-worker`, `luminagrid-offline-watcher`, and `cloudflared`) from the operator Windows PC to an always-on Linux VPS/VM.

> **Important:** Live production still runs locally on the operator Windows PC until you explicitly provision a Linux host and execute this migration. No cloud hosting has been purchased or modified.

## Services Included & Coordination

| Service | Port / Role | Restart / Drain Policy |
| --- | --- | --- |
| `luminagrid-ingestion` | `127.0.0.1:8443` — HMAC-SHA256 GSM ingestion + SQLite WAL ledger (defaults to fail-closed staging HTTP 403 until authorized) | `restart: unless-stopped`, `stop_grace_period: 35s` |
| `luminagrid-api` | `127.0.0.1:8787` — Authenticated Firebase Admin Management REST API (`/api/v1/*`) | `restart: unless-stopped`, built-in `/api/v1/health` probe |
| `luminagrid-fault-worker` | Authoritative `fault_report`, `streetlight/status`, and `super`/`electrician` notifications | `restart: unless-stopped`, `FAULT_POLL_INTERVAL_MS=5000` |
| `luminagrid-energy-worker` | Authoritative idempotent trapezoidal kWh & PHP cost integration (`energy_monthly`) | `restart: unless-stopped` |
| `luminagrid-offline-watcher` | Guarded commissioned-SID (`1,2,3,4`; excludes SID 5) heartbeat timeout sweeper | `restart: unless-stopped`, 30 s sweep |
| `cloudflared` | Cloudflare Named Tunnel `luminagrid-node1` -> `https://api.luminagridph.com` | `depends_on: [luminagrid-ingestion, luminagrid-api]` |

## Cloudflare Tunnel Routing (`api.luminagridph.com`)

Add the single `/api/v1/*` Published Application Route in Cloudflare Zero Trust -> Networks -> Tunnels -> `luminagrid-node1` (preserving existing GSM routes untouched):

1. `api.luminagridph.com` path `^/v1/device/staging-probe$` -> `http://127.0.0.1:8443` *(existing — do not modify)*
2. `api.luminagridph.com` path `^/v1/device/telemetry$` -> `http://127.0.0.1:8443` *(existing — do not modify)*
3. `api.luminagridph.com` path `^/api/v1/.*$` -> `http://127.0.0.1:8787` *(new Management API route)*

## Exact Windows-to-Linux Migration Checklist

1. **Quiesce Windows Host:** Stop all Windows sessions (`STOP_LUMINAGRID.cmd <runId> finish` / `STOP_LUMINAGRID_NODE1.cmd`), verify port `8443` closed and `unresolved == 0` in `four-node.sqlite` & `node1-ledger.sqlite`.
2. **Backup & Transfer Ledgers:** Copy quiesced `four-node.sqlite`, `node1-ledger.sqlite`, `calibration/registry.json`, and `calibration/registry-hmac.key` over SSH/SCP (`chmod 600`) to `/var/lib/luminagrid/`.
3. **Provision Secrets (`chmod 600`):** Place `luminagrid-workers-sa.json`, `node1..4-hmac.hex`, and `node1..4-firebase-auth.json` inside `/etc/luminagrid/secrets/` (never commit to Git).
4. **Stop Windows `Cloudflared` Service** (avoid split-brain tunnel connectors), then start the Linux stack:
   ```bash
   export LUMINAGRID_SECRETS_DIR=/etc/luminagrid/secrets
   export CLOUDFLARE_TUNNEL_TOKEN="<tunnel-token>"
   docker compose -f deploy/linux-24x7/docker-compose.yml up -d --build
   ```
5. **Verify Health & Backups:**
   - `curl -fsS https://api.luminagridph.com/api/v1/health` -> `{"ok":true,...}`
   - Schedule `scripts/backup-sqlite.sh` daily via cron (`0 3 * * *`) and test `scripts/restore-sqlite.sh` on a scratch directory.
