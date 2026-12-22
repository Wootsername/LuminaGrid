# Phase 12 host readiness and first Node 1 receipt test

The package is disabled. Host purchase, deployment, network changes, real credentials, and a physical test require separate owner approval. Option A continues to use SQLite for private ingestion state and Firebase for the eventual application data. A receipt query has no Firebase dependency.

## Approve the host and runtime

- Confirm the actual Linux x64 operator, trust boundaries and approved hostname. Keep the service on localhost. Review any separately proposed, approved TLS passthrough and public ingress independently. The Phase 12 unit opens no public socket.
- Verify the Node archive against the signed upstream manifest with trusted release keys before installing an approved release. Use the exact Phase 11 archive checksum, derived installed executable digest and SQL source ID. Root-own the release, pin and launcher directories. Never let the service account replace their files. Review later Node security fixes and requalify any updated pin before use.
- Create a dedicated unprivileged service account and group. Keep its group membership narrow. Validate filesystem isolation, effective network denial/loopback allowance, resource limits, service timeouts and restart behavior on the eventual host. The lab tested systemd syntax using a temporary copy with executable substitutions, so the installed unit, service identity, mount ordering, egress policy and kernel enforcement remain unverified.
- Review the persistent volume, backup and disk-full process from Phase 11. Validate disk flush and recovery on the actual backing store. Windows and WSL process-kill and sync results provide local evidence only. [Phase 11 host and recovery checklist](../phase11/HOST_AND_RECOVERY.md)

## Separate authority and storage

| Location | Contents and authority |
|---|---|
| /srv/luminagrid-receipt | Existing closed SQLite snapshot, exact signed approval bytes and detached signature. Dedicated persistent ext4 mount with root-owned directory and service group. |
| /srv/luminagrid-receipt-authority | Current generation and approval digest. Separate protected ext4 mount, with a lifecycle independent of snapshot restore. |
| /etc/luminagrid-receipt | Root-owned approved profile, trusted Ed25519 public key, TLS files, and per-reference credential files in protected subdirectories. |
| /run/luminagrid-receipt | Writable only to the service identity. Contains the Phase 10 inode-based lock. No database or credential belongs here. |

Root ownership here describes the Linux access policy for published files. Create distinct administrative custody for snapshot publishing, approval signing, current-head advancement, and key provisioning. The offline signer private key stays entirely outside the service. The protected current head must survive or be authoritatively recovered independently of ledger backups, machine restores, and image rollbacks. Using separate ext4 devices establishes a local separation check. It does not establish independent backup or administrative custody by itself.

Use 0750 for the protected directories and 0440 for the profile, signer public PEM, ledger, approval bytes, signature, head, TLS files and raw key files. The files are regular, single-link files. Verify traversal, ownership and modes on the actual system and prohibit runtime access to other groups, cloud credentials, writable deployment paths and provisioning endpoints. The production layout requires two different ext4 device IDs and the unit expects both paths to be mountpoints. The WSL fixtures did not install that layout.

The files have fixed names so runtime requests cannot choose paths:

- `current.json` in the authority mount contains exactly `schema: 1`, a positive safe-integer `generation`, and `approvalSha256` for the exact manifest bytes. Only the independent authority advances it. Treat a missing current record as unavailable and keep ingress closed.
- `approval.json` beside the snapshot contains exactly `schema: 1`, `generation`, `hostname`, `audience`, `snapshotSha256`, `issuedAt`, `expiresAt`, and `devices`. Timestamps are UTC epoch milliseconds, with an approval window of at most 24 hours. Use a shorter approved pilot window. `approval.sig` is the 64 raw bytes of the Ed25519 signature over the exact JSON file bytes.
- Each signed device entry contains `deviceId`, `keyId`, `version`, `reference`, `sid`, `logicalNode`, `active`, and `keySha256`. Versions and streetlight keys are strings. The pilot binds node001 to "1", node002 to "2", node003 to "3", and node004 to "4". Use different device IDs, streetlight bindings and key references. An active record has a digest of the 32-byte key stored as `keys/<reference>.key`. A revoked record has a null digest and must agree with the snapshot. Make these references and documents accessible only to authorized operators and the service group.
- `approval-signer.pem` is the offline authority's separately installed Ed25519 public key. The service refuses a private PEM. Protect the root-owned pinned public key from unauthorized substitution. No signing or issuance tool is part of the runtime.

## Publish, rotate and recover

1. Stop and drain independent writers, dispatchers and the receipt listener. Obtain a coherent snapshot using the Phase 11 backup procedure. Verify exact registry/nonce/request state, integrity and the SQLite rollback-journal header. Keep the authoritative writable ledger in WAL/FULL. Omit WAL, SHM and journal companions from the closed receipt image.
2. Verify trusted real-time clock, profile, certificate chain and root pin, endpoint hostname, device bindings, versions and revocation history. Provision a real Node 1 pilot key only under separate approval. Keep it out of source, environment variables, command lines and logs. Review encryption at rest, host access, secure device-side storage and revocation responsibility. Firmware reuse was intentional. Preserve the original source setting node003.
3. Have the separate signer and approval authority verify the full package. Install immutable staged files using a reviewed sync/publish procedure. Advance the independent generation and digest as the operator-defined cutover. A bad partial publication fails closed. Never reconstruct the independent current head from a restored snapshot or bundled old signature.
4. Before replacing files, drain the service. For revocation or emergency rotation, advance or invalidate the independent head promptly, then drain. The provider checks head and snapshot before and after key I/O. A changed head retires the running generation. A request whose final authority check finished before invalidation can still finish its read-only response. Use drain and quiescence for the cutoff when an exact boundary is necessary.
5. Fail closed on loss of independent authority, an expired lease or a stale snapshot. After a crash, establish process quiescence and inspect the exact lock before an authorized stale-lock removal. Recompute the lock path for a replacement inode. Never start against a backup simply because it is schema valid. Restore the independently approved current image or reconcile and obtain a new approval first.
6. Revalidate with the actual service account and systemd, including missing mount, missing head, stale generation, key permissions, clean and abrupt stop, exhausted disk, restart and logs. Confirm that no routable listener or Firebase credentials are reachable through the receipt runtime. Keep the supplied profile disabled and do not create the owner authorization marker before approval.

## Before authorizing one physical Node 1 test

1. Obtain explicit approval for the isolated host, protected key ceremony, real hostname, chain/root, and a separately reviewed isolated firmware upload. Confirm the real Node 1 board and provision its intended node001/"1"/1 mapping. Do not reuse synthetic key bytes. The Phase 10/11 operator evidence and transport milestones remain valid.
2. Verify the approved runtime, separate current head, immutable snapshot, staged key/version bindings and current revocation status. Quiesce all independent recovery and writers. Capture a protected pre-run file digest and logical registry, nonce and request state. Do not send firmware or host secrets with evidence.
3. On a controlled route, verify chain, hostname, SNI, Host and trusted UTC. Sign one unknown receipt using the unchanged Phase 7 wire protocol. Confirm HTTP 404 with `receipt_not_found` and the separate safe server decision `authenticated_receipt_not_found`. An unrelated HTTP 404 is insufficient.
4. Compare post-run snapshot hash and registry, nonce and request state. Confirm no outbox, heartbeat, telemetry or recovery effects through the receipt process. Collect redacted evidence and drain the service. A physical HMAC milestone is recorded only after that operator evidence exists.

The later writing service remains gated by the documented ID-token-in-URL issue. The intended follow-up is an ordinary authenticated Firebase SDK transport review with no token-bearing URL fallback, genuine credential verification and restrictive Rules/IAM. The current adapter and production access policy are preserved. [Phase 9 token design](../phase9/TOKEN_ISSUER_AND_REFRESH_DESIGN.md)
