# Node 4 single production receipt result

Approval `NODE4-RECEIPT-PRODUCTION-20261130-03`. Run `four-node-node4-20261130-03`. November 30 Manila.

**Device receipt PASS. Overall run incomplete. One backend receipt remains unresolved.**

- COM9 verified Node 4, saved calibration, disarmed flags and three `NIGHT - NORMAL` samples. The first startup stopped before dispatch because the child shell could not resolve START by filename. The launcher now uses its absolute path. The zero-dispatch artifacts were archived under `.startup-path-failure.*`. The next startup captured a fresh baseline.
- SID 4 sent one command at 01:53:41. No other SID sent. Request `242b091faac37a61c7d633668cbd0cf8` authenticated at origin and committed reading `r_3384212_ac59a3f2` timestamped 01:53:45. Origin finished HTTP 200 about 685 ms after arrival, with Ray `a62379504fb5853b-HKG`. The device verified TLS and the receipt. Its HTTP stage took 1,720 ms and modem cleanup reported `CIPSHUT_OK`.
- The admission cap closed normally. A lifecycle event in the supervisor status file lacked snapshot fields. The runner treated it as a failed active-scope assertion and issued emergency STOP while the worker was running. The worker logged failure after that cutoff and the ledger remains `CONFIRMED / STARTED`, with no proof. The runner now waits for a full snapshot after the normal `admission_count` lifecycle event while continuing to collect serial evidence. No further live test was run.
- Read-only Firebase verification confirmed the new reading and matching heartbeat, and the prior Node 4 reading still present. Counts changed from `1313 / 529 / 2 / 2` to `1313 / 529 / 2 / 3`. Compared SID 1–3 data, historical SID 2 readings, rules and notifications were preserved. Node 4 remained Active. Its energy cursor still points at `r_689545_21de7ba7`, and monthly energy was unchanged. The gap was 44 minutes 49 seconds, outside the 60-second interval policy. Hosted rendering of the fresh reading is pending operator confirmation.
- Unified emergency STOP restored staging HTTP 403 and unified release stopped the origin. Workers stopped, port 8443 was free, and the origin lock was absent. The original four-packet FAIL is preserved.

The approved send is consumed. Preserve the protected receipt ledger, before/after baselines, and serial and origin traces. Worker reconciliation for the existing receipt is the remaining production task. It requires a separately reviewed recovery path for this receipt and authorization for any worker writes. Unified launcher promotion remains pending.
