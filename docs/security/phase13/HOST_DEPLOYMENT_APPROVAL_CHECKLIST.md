# Host deployment approval checklist

This is a future operator review. Inspections below are for an already authorized, designated host or an offline review copy. They do not install a unit, enable it, start the application, open a listener, change mounts or issue credentials. Leave the existing profile disabled and owner marker absent until the designated decision gate.

## Local evidence and real-host checks

| Requirement | Reviewed enforcement and local evidence | Acceptance on the selected host |
|---|---|---|
| Explicit approval only | Phase 12 disabled unit has mountpoint and OWNER_APPROVED conditions. CLI requires exact --start-approved, unprivileged Linux and enabled staging review profile. | Verify root-owned release/profile/marker custody and keep profile disabled before approval. The marker is an operational gate, with cryptographic authority enforced separately. |
| Exact executable and SQLite | Unit checksum before invocation, Phase 12 runtime preflight rehashes the running file and checks x64, SQLite 3.54.1/source ID and floor. Wrong executable refused in focused test. | Verify official signed archive, installed executable and provenance. Review patch/security status at deployment. Experimental node:sqlite warning persists. |
| Snapshot and authority | Phase 11 guard requires existing closed snapshot and exact digest. Phase 12 verifies signature, independent current generation/payload digest, expiry, sidecar exclusion, file identity and registry agreement. | Verify two distinct local ext4 media and independent current-record custody. Prove read access using the real service UID/GID. Exercise missing/altered snapshot, invalid signature and valid older package in an isolated approved drill. |
| Protected keys | Phase 12 opens bounded regular single-link files, binds digest/version/device and rechecks live authority around I/O. Local tests reject known public fixture keys and substitutions. | Verify permissions, ACLs, root-owned ancestry and key custody. Confirm known Node 1/Node 3 identities are independent. Public synthetic values remain invalid for operations. |
| Endpoint identity | Phase 10 config rejects production Firebase aliases and incorrect profile. Phase 12 approval signs hostname/audience. TLS profile validates selected chain/root fingerprint, certificate SAN, expiry and key match. Phase 10 enforces SNI and exact Host. | Validate actual approved host/certificate, localhost bind and proxy byte transparency. Verify public IPv4/TLS only after the owner approves public ingress. |
| Least privilege | Phase 12 package uses User/Group, read-only paths, sandbox and loopback IP policy. WSL passed a non-root read-only fixture drill and static unit review. | Test actual service group membership, read-only mounted paths, inability to acquire privileged credential files, effective cgroup/BPF policy, mount ordering and host firewall. |
| Lock and shutdown | Actual child test denied duplicate startup. Graceful shutdown removed the owned lock. Abrupt kill left it for review. | Check no competing instance or writers. SIGTERM and drained socket/lock behavior must pass. Review stale file only after proving old process and socket gone. |
| Scope and bounded load | Phase 10 exposes read-only receipt methods, max 8 sockets and 4 app jobs in template. Fresh test process reported zero outbound attempts and no writer or Firebase module. | Independently verify source/module composition and no Firebase credentials or dispatch processes. Test caps, terminated sockets, rate limits, journal quotas, CPU/memory and resource isolation. |

Static tests used a temporary copy of the disabled unit with executable paths substituted. They did not exercise the live service account, mount dependencies, power loss, network namespaces, LSM or kernel network enforcement. The unit is Type=exec. A systemd active state alone is insufficient application readiness. Require the safe `receipt_host_ready` event and a verified localhost probe during the later authorized host drill.

## Read-only inspections for an approved host

Review the immutable release files first. From a private operator session, use only known trusted paths. A command failure is evidence to stop and review, not to create placeholder directories or rewrite their permissions automatically.

~~~sh
uname -m
systemd-analyze --version
findmnt --mountpoint /srv/luminagrid-receipt -o TARGET,SOURCE,FSTYPE,OPTIONS
findmnt --mountpoint /srv/luminagrid-receipt-authority -o TARGET,SOURCE,FSTYPE,OPTIONS
stat -c '%F %a uid=%u gid=%g links=%h dev=%d' \
  /srv/luminagrid-receipt /srv/luminagrid-receipt-authority \
  /srv/luminagrid-receipt/ledger.sqlite /srv/luminagrid-receipt-authority/current.json
id luminagrid-receipt
sudo -u luminagrid-receipt test -r /srv/luminagrid-receipt/ledger.sqlite
sudo -u luminagrid-receipt test ! -w /srv/luminagrid-receipt/ledger.sqlite
sudo -u luminagrid-receipt test ! -w /srv/luminagrid-receipt
sudo -u luminagrid-receipt test ! -w /srv/luminagrid-receipt-authority
ss -ltnp
~~~

Check every protected ancestor, TLS file, approval source and key file with `namei -l`, `stat` and `getfacl` in the private session. Check regular 0440 single-link files, 0750 directories, root ownership and the intended service group. Avoid commands that dump key, profile or live environment values. Before any local service validation, check that the host and provider firewalls allow no public receipt entry and that 8443 never binds publicly.

Use upstream release key fingerprints verified independently, and verify the downloaded manifest's signature. Compare Linux archive SHA-256 to the exact Phase 11 pin and the installed binary to the Phase 12 manifest before executing it. The last inspection below runs only the SQLite in-memory runtime probe.

~~~sh
gpg --verify SHASUMS256.txt.sig SHASUMS256.txt
sha256sum -- node-v24.22.3-linux-x64.tar.xz
sha256sum --status --strict --check /opt/luminagrid/backend/ingestion-phase12/deployment/node-linux.sha256
sudo -u luminagrid-receipt env -i PATH=/usr/bin:/bin NODE_DISABLE_COMPILE_CACHE=1 \
  /opt/luminagrid-runtime/bin/node -e 'const r=require("/opt/luminagrid/backend/ingestion-phase12/src/runtime.cjs"); console.log(JSON.stringify(r.preflight(process.execPath,{hosting:true})))'
~~~

Use `systemd-analyze verify --man=no --generators=no` against an offline review copy with a .service suffix. Use `haproxy -c -f "$REVIEWED_EDGE_CONFIG"` only for parsing the approved candidate config. Treat missing binaries or paths as failed acceptance. If an approved later unit is already present, inspect restricted properties via `systemctl show` (User, Group, MainPID, NoNewPrivileges, ProtectSystem, ReadOnlyPaths, IPAddressDeny, IPAddressAllow, MemoryMax and LimitNOFILE). Do not dump environment, service credentials or configuration contents. Only after authorization use a private redacted operational journal review of allowed events.

## Final release gates

1. Verify archive and source hashes, distinct mounts, approvals, private key protections, correct scope, loopback bind and configured limits. Keep all recovery and write-capable processes stopped for the receipt test.
2. In a synthetic disposable host drill, demonstrate failed startup on unknown state and prove actual egress confinement, graceful and abrupt stop, restored snapshot and stale-head rejection. Check `PRAGMA quick_check` and logical table counts through a read-only trusted connection where applicable. Preserve closed snapshot hash before and after.
3. Prove independent generation recovery outside VM rollback. Read back and agree on the authority's current record from the custodian's source. Receipt-only can be tested independently of Firebase, with no staging RTDB project or credentials.
4. Apply the separate endpoint and Node 1 acceptance checklist only after operator approval. Do not extend credential scopes or substitute an alternate host to overcome failure.

[Phase 12 deployment and custody format](../phase12/HOST_AND_NODE1_CHECKLIST.md) · [Phase 12 unit](../../../backend/ingestion-phase12/deployment/luminagrid-receipt.service.disabled) · [Node signed release verification](https://nodejs.org/en/download/archive/v24.22.3)
