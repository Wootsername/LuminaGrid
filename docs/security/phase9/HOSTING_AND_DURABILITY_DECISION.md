# Hosting and durability decision

Decision: recommend OptionA for the small staging pilot, conditional on reviewed persistent storage and operating ownership. Nothing is deployed or purchased. No provider account, billing plan, filesystem/fsync guarantee, service hostname or certificate is verified.

## Comparison

| Concern | OptionA: one supervised host + local SQLite | OptionB: managed transactional database |
|---|---|---|
| Initial implementation | Retains validated Engine/ledger; separate safe bootstrap needed | Requires ledger migration, schema/lease/transaction adapter and full failure validation |
| Durability | WAL/FULL on persistent local filesystem; one active service host; backup/recovery operator responsibility | Provider durable commits/backups reviewed; network outages/transaction semantics still need tests |
| Concurrency | SQLite serializes writers; bounded application jobs and single-host lease ownership | Better multi-instance potential, with unique constraints and transactional ownership |
| Credentials | OS-isolated HMAC provider; no Firebase credential for receipt-only | Database least-privilege login plus secret provider; more secret lifecycle work |
| Failure recovery | Same-volume restart; ledger loss/rollback requires stop/reconcile/key barrier | Provider failover/PITR plus outbox reconciliation; no automatic cross-system exactly-once |
| TLS | Node certificate/CA policy and a byte-preserving TCP front end | Same application TLS work plus encrypted DB connection |
| Pilot complexity | Lower, if an operator can maintain a VM | Higher initial design/testing and recurring cost |
| Suitability | Recommended for four-node academic staging | Choose if safe single-host persistence cannot be provided |

SQLite WAL requires processes on the same host and does not work over a network filesystem. Do not use OneDrive, an object-storage/FUSE mount, a shared multi-host ledger or ephemeral instance/container disk. [SQLite WAL requirements](https://www.sqlite.org/wal.html).

## Concrete proposed topology

Operator-approved DNS -> bounded TCP443 front end -> byte-preserving TLS passthrough -> existing localhost Node HTTPS policy -> read-only receipt registry/HMAC provider.

Use a small controlled Linux VM with reviewed persistent local SSD/block filesystem, one unprivileged supervised Node process, persistent ledger path outside the source checkout, strict file permissions, encrypted backups and locked-down administration. A Singapore-region VM is a proximity proposal, not an existing resource.

For the first test, use an existing pre-provisioned ledger through the Phase9 read-only view, no Firebase runtime credentials/adapter, no recovery scheduler and no normal telemetry route. Restrict provisioning/broker/admin processes separately. Cloud bootstrap, fixed localhost listener port, process lock, OS sandbox, token provider and certificate lifecycle remain to be implemented/reviewed under separate authorization; the existing synthetic local launcher is not a cloud bootstrap.

A TCP-only front end avoids inserting X-Forwarded-* headers rejected by Phase7, preserves SNI/Host and original HTTP framing, and can cap connections before Node. No front-end configuration is enabled here. TLS termination at a reverse proxy is an alternative only after header/framing/timeouts/Host behavior and BearSSL compatibility are tested. Do not silently add untrusted forwarding headers or redirects.

## Planning costs, USD, checked 2026-11-18

Published DigitalOcean Basic regular examples:1GiB/1vCPU/25GiB SSD is$6/month;2GiB/1vCPU/50GiB SSD is$12/month. Recommend budgeting the2GiB option rather than assuming the minimum fits operations. These are provider examples, not an approved purchase/account quote. [Droplet pricing](https://www.digitalocean.com/pricing/droplets).

Weekly image backups are listed at20% of Droplet cost; daily at30%. A$12 VM plus weekly images is therefore about$14.40/month before domain, separate consistent ledger backups, tax, extra traffic and any issuer/broker hosting. Images alone are not an application-consistent SQLite backup strategy. [Backup pricing](https://www.digitalocean.com/pricing/backups).

The managed PostgreSQL page lists a1GiB node at$15.15/month and storage pricing at$0.215/GiB/month with selectable minimums. A separate application host is still required; obtain an actual region/storage/HA quote. Budget roughly$3045/month for a small app+managed-DB arrangement as a planning range, not a guaranteed total. Do not claim a single basic DB node is HA. [Managed database pricing](https://www.digitalocean.com/pricing/managed-databases).

Firebase currently lists Spark RTDB100 connections,1GB stored and10GB/month downloads; Blaze lists no-cost storage up to1GB then$5/GB, and downloads up to360MB/day then$1/GB. Actual project plan/account charges are NOT VERIFIED. The non-writing receipt test should generate no RTDB traffic. [Firebase pricing](https://firebase.google.com/pricing).

Future high-rate telemetry is not automatically free:4nodes at a hypothetical2-second interval produce172,800 records/day; at200bytes each that is about1.04GB raw payload/month before keys/indexes/overheads/retention. This is arithmetic, not proven GPRS throughput. Root-reading existing workers/dashboard traffic can dominate bandwidth. Set budgets/alerts, retention and measured sampling before continuous operation; do not change energy formulas or production totals.

## Required durability acceptance

- Pin/review the Node runtime; existing24.14 SQLite is experimental. Retain WAL/FULL, busy timeout, unique device/request/reading/nonce constraints, leases and verified COMPLETE semantics.
- Verify persistent volume identity/ownership/fsync behavior, disk-full/read-only-volume behavior, service lock and single active host. No auto-initialization of a missing expected ledger.
- Stop/drain admission on shutdown; bound application concurrency and pre-authentication TLS sockets. Existing in-memory per-IP limits alone are insufficient.
- Produce consistent SQLite online backups or a checkpointed stopped copy; never copy a live main db while ignoring WAL. Encrypt off-host copies, record hashes/epoch/key-version metadata and rehearse restore.
- An old backup loses newer nonce/receipt/revocation state. Do not transparently resume: pause all dispatch, reconcile remote rows/pending receipts, establish a non-rollback credential/version barrier, then explicitly approve recovery.
- Test abrupt process/host loss, acknowledgment loss, duplicate retries, stale leases, old-backup restore, revoked in-flight identity, missing volume, disk exhaustion and restart policy. Local tests do not verify provider power-loss guarantees.
- Keep queue/receipt/nonce retention and storage monitoring explicit. No distributed exactly-once guarantee spans SQLite and Firebase.

## If OptionB becomes necessary

Do not replace the current ledger silently. Design PostgreSQL tables with the same unique nonce/operation/reading constraints, atomic admission/outbox transaction, row/lease claim ownership, durable COMPLETE transaction and consistent backup epoch. Review isolation/deadlock/retry/connection-pool limits. Re-run old/new concurrency, kill/restart, split remote/local commit, network partition, failover/PITR, revocation and rollback tests before any cutover. Preserve old ledger/audit and reconcile pending deliveries. No PostgreSQL implementation or migration was performed here.
