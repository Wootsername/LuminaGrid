# Node 4 receipt check and unified launcher handoff

## Handoff after worker closeout

Node 3 and Node 4 device receipt checks passed. Node 4's interrupted worker was reconciled in place with zero unresolved and no retransmission. The original four-packet FAIL remains the verdict for run 01. The existing qualified unified launchers in this directory are the promotion targets. The corrected scope, cutoff, worker drain and staging lifecycle tests passed 3/3. Retain the original Phase 59 launchers as the independently usable Node 1 fallback.

The prepared root wrappers are in `promotion/`. On separately approved promotion, verify the original root START SHA-256 is `C7D912417B800A8ABC9BD49920639C3116D87DFBB404BC50C0BBBB94A3D071D4` and STOP is `2D91055D86AC048D54D3D76145AC254E6533FC35D54E8F0C4F7F6959D74C6377`. Save byte-identical copies as `START_LUMINAGRID_NODE1.cmd` and `STOP_LUMINAGRID_NODE1.cmd` at the repository root, where their relative script paths continue to resolve. Then install the prepared wrappers at the root. START with no arguments runs read-only readiness. Production START still requires its run ID and current scoped live permit. STOP accepts the run ID and optional `emergency` or `release`. Verify the read-only entry point and run identity checks before any normal operation. Roll back by restoring the two saved originals after the unified runtime is stopped and its origin released. No root launcher replacement or four-node live activation is included in the receipt reconciliation approval.

The receipt check procedure below is historical. Its single dispatch is consumed.

Operator-approved reference `NODE4-RECEIPT-PRODUCTION-20261130-03`. Run `four-node-node4-20261130-03`. Scope `node4-receipt`, COM9, SID 4, one fresh manual command and one admission total. Admission is capped at 180 seconds and worker drain at 30 seconds. Autonomous GPRS and SMS remain disarmed. The recent two-SID run is released and its authorization is consumed.

The first preflight at 01:49 Manila verified Node 4 identity and the expected calibration in `STATUS`. It stopped at the nighttime gate when Node 4 reported `DAYLIGHT`, LDR 0 and 0.00 V. The command allowance remains unused. Evidence is `evidence/prelive-node4-20261130-014949.log`. The fresh Firebase baseline is captured only after the physical gate passes.

After explicit approval, confirm the existing Node 4 bulb is lit, LDR covered, modem on, and all serial terminals closed. Run from the repository root:

```powershell
$four = Join-Path $PWD 'docs\deployment\phase60\four-node-runtime'
& "$four\preflight-node34-readonly.ps1" -Sid 4 -Port COM9 -PhysicalOnly
& "$four\run-node34-sequential-20261130-02.ps1" -Node4ApprovalReference NODE4-RECEIPT-PRODUCTION-20261130-03
```

Stop if the physical check fails. The runner captures a protected baseline, verifies historical replay coverage through the unified launcher, and binds SID 4 only. It captures a fresh device receipt, matching authenticated origin arrival and HTTP 200 finish, exact Firebase reading and heartbeat readback, and completed worker evidence. Use unified STOP to close admission and release the origin after staging HTTP 403. On a timeout or ambiguity, preserve the serial and origin traces and reconcile read-only. The packet cap precludes a retry. Confirm the fresh P-004 timestamp in the authenticated hosted dashboard.

Expected Firebase change is one new SID 4 reading and its matching heartbeat, with only the applicable SID 4 worker effects. Compare against the baseline to confirm prior SID 4 records and SID 1–3 branches are preserved. A single new sample verifies communication. Energy interval creation depends on the existing cursor and gap policy. The original four-packet FAIL remains in the qualification record.

After receipt verification, prepare promotion of the isolated START and STOP candidates. Capture the current root launcher hashes and preserve the Phase 59 Node 1 fallback. Check the promoted candidate's readiness, scope enforcement, dry shutdown and fallback entry points before replacement. A separate approved all-four run and four current port assignments are prerequisites for enabling live operation. Account ID migration is outside this plan.
