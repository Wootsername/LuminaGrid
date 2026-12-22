# Disabled single-host Linux proposal and recovery checklist

Status: PLAN ONLY. No machine, mount, account, certificate or public endpoint was created. backend/ingestion-phase10/deployment/luminagrid-receipt.service.disabled is a review artifact, not an installed service.

## Runtime and deployment gate

Observed local runtime: Node24.14.0, SQLite3.51.2, experimental node:sqlite; setAuthorizer is available. No runtime upgrade was performed. The staging read-only ledger refuses SQLite below3.51.3. SQLite documents a rare WAL reset race in3.7.0-3.51.2 when connections concurrently write/checkpoint;3.51.3 fixes it. The conservative gate does not automatically allow older backports. Passing disposable tests does not prove absence of that race. Review and pin a supported patched24.x runtime, then rerun ALL suites under it before staging. Sources: [Node24.14 SQLite API](https://nodejs.org/download/release/v24.14.0/docs/api/sqlite.html), [SQLite WAL/reset documentation](https://www.sqlite.org/wal.html).

The supplied CLI is local synthetic testing only. The unit intentionally references a future protected-bootstrap.cjs driver outside the checkout: no real provider driver/key exists. Implement/review it separately using the narrow API in ARCHITECTURE_AND_SECURITY.md, with generic lifecycle errors and awaited shutdown. Do not substitute the synthetic CLI. Installing a driver or setting review booleans does not itself authorize deployment.

## Proposed filesystem and supervision

| Path / authority | Proposed owner:group and mode | Purpose |
|---|---|---|
| /opt/luminagrid release |root:root, directories0755, sources0644|Immutable new runtime plus unchanged Phase7 protocol/HTTP dependencies; no runtime write|
| /opt/luminagrid-runtime |root:root, reviewed executable/runtime|Pinned supported Node; no install/update by runtime|
| /srv/luminagrid-receipt |root:luminagrid-receipt0750, dedicated mounted persistent local volume|Existing administrative ledger, never created by service|
| ledger.sqlite |trusted admin:luminagrid-receipt0440|Read-only pre-provisioned registry/receipts|
| /etc/luminagrid-receipt |root:luminagrid-receipt0750|Private explicit profile and approved provider material|
| profile/root/chain |root:luminagrid-receipt0440|Reviewed exact host/audience/CA/root digest and references|
| TLS key / local provider source |root:luminagrid-receipt0440, parent0750|Runtime read only; never repository, environment dump or journal|
| /run/luminagrid-receipt |luminagrid-receipt:luminagrid-receipt0700|Only writable service location,0600 inode-bound lock|

Review actual filesystem durability/fsync, encryption at rest, space/retention and operator ownership. Do not use OneDrive, network/multi-host WAL, ephemeral container disk or a mirrored live SQLite file. The receipt identity must not own the ledger parent, replace its inode, alter registry data or access production credentials. Refuse a missing mount or ledger. No schema migration, copy-on-start or automatic enrollment is permitted.

Read-only WAL opening can require existing readable WAL/SHM sidecars or directory-write/immutable conditions. Keep the service's ledger directory read-only: use an administratively prepared coherent, quiescent state and test the actual Linux mount/permissions/sidecars. Do not add immutable=1 to a changing database or grant directory write merely to hide a failed startup. Only an independent trusted maintenance workflow may checkpoint/create a consistent snapshot. Confirm logical content and file-set evidence before/after; SHM bookkeeping is not a telemetry write. See the WAL source above.

The unit proposes an unprivileged process, no capabilities/core dumps, strict filesystem protections, a persistent mount condition, localhost-only IP filtering, connection/job caps in the application and bounded restart attempts. /run locks survive service restart; stale locks require review. A reboot clears /run, so check no other host/private namespace serves the same ledger before starting. Linux/systemd/BPF support, effective permissions, shutdown under load and provider timeout behavior are NOT VERIFIED here. [systemd execution controls](https://www.freedesktop.org/software/systemd/man/latest/systemd.exec.html).

## Network and certificate lifecycle

Keep Node on localhost8443. A later separately authorized bounded TCP443 passthrough may forward raw TLS to that socket; no HTTP header or PROXY-protocol injection. Verify exact DNS ownership, fresh routing, TLS1.2, SAN, complete chain, trusted root fingerprint, SNI and HTTP Host. Never use a Firebase/production hostname, invented permanent IP, trust-all TLS or public synthetic credentials. No edge listener was created.

The application has no outbound network requirement. Enforce egress denial for its identity; a real provider must fit the reviewed local protected boundary. Admin/certificate automation runs separately. For renewal, obtain and validate the new chain/key outside the runtime, stage regular files (the loader rejects symlink material), review CA/pin changes and ESP32 trust compatibility, stop/drain, atomically install under admin ownership, restart, and independently verify the endpoint. There is no automatic insecure fallback, root replacement, SIGHUP reload or ACME client inside the receipt process.

## Single-instance, shutdown and restart

src/instance-lock.cjs derives the basename from SHA256(file device:inode), under /run/luminagrid-receipt for staging. Compute the expected path with expectedInstanceLockPath(existingLedger,'staging-review') during private profile preparation. Alternative filenames fail closed. The directory must be protected and common to all processes serving that inode. The lock is single-host/inode coordination, not a distributed lease.

On normal SIGTERM the future driver awaits service.stop(): deny new work, drain/destroy bounded sockets, wait for bounded key evaluation, close SQLite, release only its own inode/token lock. No recovery/dispatch follows restart. Never replace a live ledger file. Atomic exclusive lock acquisition rejects duplicate instances and stale files.

After abrupt kill: keep ingress closed, establish from service manager/process list/file users that the old process and every independent writer/worker are stopped; compare private lock PID/token/inode with the approved ledger/host. Only an authorized operator may remove a proved-stale lock. Never use automatic age-based deletion or kill an unrelated process based solely on a recycled PID. Reopen the same validated ledger read-only; verify safe event and no-write state before restoring ingress.

## Backup, restore and rollback checklist

1. Record release/config/root fingerprints, ledger schema/version, device key versions and revocation epoch in private evidence; do not export key bytes or row bodies into logs.
2. Stop/drain the receipt service and all independent ledger writers/recovery. Keep the edge closed and confirm quiescence. The receipt process cannot create its own backup/checkpoint.
3. A separate authorized SQLite maintenance identity takes a consistent SQLite backup or stopped/checkpointed file set using reviewed tools. Never copy a live main database while ignoring its WAL. Encrypt off-host backup and record hashes; restrict access and test restore on an isolated host. [SQLite backup API](https://www.sqlite.org/backup.html), [backup/restore corruption risks](https://www.sqlite.org/howtocorrupt.html).
4. Restore drill: verify mount identity, coherent file set, quick_check/schema, ownership, secret-reference availability and independent revocation/version record. Recompute the lock path after any inode replacement while all services remain stopped.
5. An old backup can roll back receipts/nonces/revocations. Do not resume a writing service automatically. Reconcile pending/remote effects, enforce a non-rollback credential-version/revocation barrier and obtain separate writing recovery approval. Receipt-only cannot establish exactly-once delivery or repair state.
6. Binary rollback alone must preserve the newest ledger and key policy. If the old binary cannot safely read it, remain stopped. Never delete records or weaken checks to make rollback start.
7. Monitor missing-volume/permission/schema/runtime errors, restart bursts, certificate expiry, disk space and safe decision rates. Verify Linux crash/host-loss/disk-full/recovery drills before deployment; local process tests do not prove power-loss durability.

No command in this proposal has been executed on an external host. Host provisioning, software installation, provider integration, credentials, deployment, public routing and hardware upload each remain separate approval steps.
