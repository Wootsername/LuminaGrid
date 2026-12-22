# Concrete implementation plan: proposed Option A

Status: review plan only. No implementation, migration, deployment, credential issuance or firmware change is authorized by this document.

## Gate0: accept the architecture and operating responsibility

Owner reviews ADR-STORAGE.md, the bounded guarantee/revocation statements, fixed-host budget and actual sampling/retention objectives. Record acceptance of A (SQLite delivery ledger plus Firebase application data). If no operator can maintain a persistent single host, stop and explicitly reconsider B; do not deploy SQLite to ephemeral storage to avoid the decision.

Keep the established Node1 intent node001/"1"/1 and the legitimate reused Node3 source unchanged. Preserve all Phase4-10 artifacts; no earlier general connectivity experiment needs repeating.

## Gate1: correct runtime before any hosted SQLite writer

Select a supported, security-reviewed Node24.x build that preserves setAuthorizer and bundles SQLite>=3.51.3, or separately review an official fixed backport with corresponding gate changes. Verify the ACTUAL embedded library using node:sqlite SELECT sqlite_version(), not an unrelated sqlite3 executable/Python version or a Node version label alone. Pin the runtime image/package and integrity evidence.

Rerun unchanged Phase7/8/10 suites plus this review's characterization tests with it, including process-kill, concurrent admission and WAL/checkpoint conditions on disposable files. Add an acceptance drill for the documented race's applicable operating pattern using upstream guidance; passing ordinary tests alone does not establish that an unpatched build is safe. Do not install/update during this architecture review.

Exit: patched-runtime evidence, regression results and reviewed rollback binary. Existing Phase10 staging gate stays enabled as a refusal of unreviewed versions.

## Gate2: finish isolated hosting and protected provider

Implement/review the real protected-reference provider driver with separately authorized Node1 test-only provisioning. Use the Phase10 frozen API, secret-reference/version binding, safe decision logging and exact endpoint/CA settings; public fixtures remain forbidden on any hosted service.

Approve persistent local filesystem, owner/groups/modes, existing-ledger fail-closed startup, inode-bound single-instance guard, egress isolation, supervisor and certificate lifecycle. Exercise missing mount/ledger, permissions, stale lock, disk-full, termination/drain, backup and isolated restore. No auto-initialization, production data copy, or OneDrive/network ledger. Review patched runtime under actual Linux before enabling the disabled proposal.

Exit: approved receipt-only deployment artifact/configuration, still no Firebase credential/dispatcher in that process.

## Gate3: one controlled non-writing Node1 validation

After distinct deployment, isolated firmware integration and upload approvals, follow phase10/NODE1_PROVISIONING_AND_NON_WRITING_RUNBOOK.md. Require verified TLS AND404 receipt_not_found AND safe authenticated_receipt_not_found. Independently compare nonce/request/registry state and any authorized staging heartbeat/telemetry observations. Keep independent workers/recovery stopped.

Exit: actual operator hardware evidence of Node1 authentication and zero changes. No measured telemetry write is implied. Preserve the original operation journal on every ambiguous/noncommitted response.

## Gate4: resolve Firebase transport/identity before writing

In a NEW isolated adapter implementation, evaluate the Phase9 ordinary-authenticated SDK transport proposal. Verify WebSocket-only authentication, no REST/long-poll fallback, no token/AppCheck/refresh value in ANY URL or logs, memory-only auth state, deadlines, revocation and bounded reconnect. Use supported documented authentication; never assume ID-token Bearer headers work or substitute privileged Admin credentials.

Keep the trusted issuer outside ingestion. Genuine staging token issuance/refresh/revocation and full deployed Rules/IAM isolation require separately authorized evidence. Characterize token URLs and denied fallback in instrumented tests. Preserve exact create-or-compare telemetry and transaction-max heartbeat behavior, then run all duplicate/race/crash/lost-ack regressions.

Exit: token-privacy requirement actually met and genuine-token/Rules/IAM verification approved. Receipt-only remains independent of this work.

## Gate5: prepare a separate writing composition and recovery lifecycle

Do not make the Phase10 receipt-only process writable through a mode flag. A separately reviewed writer bootstrap may compose existing Engine/Ledger semantics plus the approved adapter/provider, requiring explicit authorization, a compatible existing ledger and the same endpoint/protocol protections. The old Ledger constructor creates schema, so a real writer launcher needs deliberate existing-state checks and trusted administrative initialization separated from service startup.

Retain BEGIN IMMEDIATE/WAL/FULL, unique nonce/request/reading constraints,64 outstanding operations/device, owner/lease fencing, bounded backoff and serialized recovery passes. Coordinate exclusive writer ownership and all maintenance with the receipt process/host locks; do not launch old synthetic local.cjs as a hosted service.

Define no-admission behavior when disk/credentials/time are untrusted, and preserve recoverability for already accepted pending work. Document that mid-flight revocation cannot undo a committed remote reading; pause/drain/reconcile rather than deleting evidence.

Exit: offline complete writer/recovery and no-write tests pass under the patched runtime; no live write yet.

## Gate6: storage and application compatibility acceptance

Approve receipt/nonce/reading-ownership retention, key-version retirement and a non-rollback revocation barrier. Never purge replay history merely to reduce cost. Measure high-rate growth and pending-query latency; optimize only in later scoped changes with regression coverage.

Take consistent encrypted backups through a separate trusted maintenance process; preserve WAL coherency, manifest/version epoch and newest key/revocation policy. Test restore with ingress/dispatch stopped. Reconcile remote effects before any recovery from an older backup.

Keep exact sensor_reading/{sid}/{rid} eight-field rows and streetlight/{sid}/last_seen measurement UTC. Verify existing fault/energy outputs on staging-shaped synthetic streams, including duplicates, out-of-order rows, midnight/month boundaries and restart. Do not reset energy totals, repair production history or loosen Rules for old Admin workers. Review least-privilege worker hosting separately; current root fault transactions need explicit containment.

Exit: measured budget/retention, backup/recovery acceptance, worker compatibility and independent security review.

## Gate7: first measured staging write and four-node rollout

After explicit first-write approval, send ONE measured Node1 operation, verify exact row+ordered heartbeat+durable COMPLETE, lose/retry an acknowledgment in a controlled window and confirm one effect. Then provision independently inventoried nodes2/3/4 under separate credentials and sid bindings, with per-node isolation, journal, timing and failure evidence.

Continuous SIM800L behavior, trusted autonomous time/DNS, physical journal endurance/power-cut recovery, heap and long-running worker hosting remain separate acceptance work. Do not infer them from local test counts.

## If the owner later selects B

Open a new migration review rather than running lab-model.cjs. Specify complete optimized guarded Rules, SDK/token privacy, current-version/lease fencing, bounded control state and durable recovery/retention first. Develop a nonauthoritative test shadow using synthetic or explicitly approved snapshots only.

A future cutover must stop/drain admissions and every dispatcher, take a consistent versioned snapshot, translate ALL device/version/revocation, nonce, operation/digest/reading-owner and pending/receipt state, verify remote effects, then switch a single authority. Never dual-admit independently into SQLite and RTDB. Preserve exact existing IDs/bodies; do not mark pending work committed merely because it was copied.

Keep the old ledger immutable. Rollback after B accepts new work requires reconciling B's newer replay/revocation/receipt state before A can restart; restoring the old SQLite file blindly is unsafe. Full production-size Rules/SDK/cloud-auth and crash/cutover tests plus owner approval are required. None of these migration steps occurred in this review.
