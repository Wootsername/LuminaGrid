# Disabled Linux hosting proposal

No installation, host access, public listener, certificate issuance, or service enablement occurred. The .service.disabled file has no Install section, requires an approval marker and a mounted persistent volume, and references a protected provider driver that does not yet exist. Renaming it is insufficient to authorize or run staging.

The public runtime API is src/bootstrap.cjs::startReceiptOnly({config, provider, logger}). A later reviewed driver must read a private explicit profile, inject ONLY the frozen protected-reference/readKey interface, call startReceiptOnly, handle SIGTERM/SIGINT with await service.stop(), and emit only safe lifecycle/decision events. It must never import the local CLI, fixtures, Phase7 Engine/Ledger writer, Firebase adapter, recovery or provisioning. No dynamic module path comes from an HTTP request. The supplied CLI intentionally supports synthetic localhost tests only.

See ../../../docs/security/phase10/HOSTING_AND_RECOVERY.md for directory modes, WAL-sidecar restrictions, ledger-derived lock naming, stale-lock recovery, backup/rollback and certificate renewal. Retain ingestion-phase7/src/protocol.cjs and https-service.cjs at their relative paths in a root-owned immutable release; no node_modules are needed by the receipt process.

The proposed network path is a separately reviewed bounded TCP443 passthrough to localhost8443. It preserves TLS bytes/SNI and HTTP Host and inserts no HTTP headers or PROXY protocol. No edge configuration or public port is enabled here. The receipt worker has no outbound Internet permission; any future protected provider must use a reviewed local protected source. Certificate renewal runs under a separate identity, outside the runtime.

A Linux reviewer must validate the unit on the actual kernel/systemd, memory limits and mount topology. Windows localhost tests do not validate these controls. Experimental node:sqlite and SQLite fix-level review are mandatory before staging.
