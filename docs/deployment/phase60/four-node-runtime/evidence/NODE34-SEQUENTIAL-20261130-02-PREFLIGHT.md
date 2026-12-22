# SID 3/4 sequential recovery preflight

Operator approval `NODE34-SEQUENTIAL-PRODUCTION-20261130-02` applies to `four-node-node34-20261130-02`. The prepared launcher profile limits admission to SIDs 3 and 4, at most one packet each and two total, with 180 seconds for admission and 30 seconds to drain. The runner dispatches SID 3 first and requires its terminal device receipt, matching authenticated origin trace and response finish, Firebase reading and heartbeat, and completed worker proof before sending SID 4. Separate serial and origin audits and passive capture after cutoff remain enabled. The offline gate and traced loopback tests passed.

At 01:18 Manila, COM8 returned Node 3 with current calibration `5.1937 / 815.00 / 38.495` and GPRS/SMS disarmed. The first physical sample was `DAYLIGHT`, LDR 0, at 0.00 V. The nighttime gate stopped preflight before opening COM9. See `prelive-node3-20261130-011844.log`. Resume once both lamps are lit with their existing modem supplies on and three consecutive `NIGHT - NORMAL` samples pass for both nodes.

No sequential permit, origin lock, listener, telemetry command, admission or production write exists for this attempt. The preceding run remains released with zero unresolved and Node 4's recorded reading `r_689545_21de7ba7`. Its four-packet FAIL verdict is preserved. Account ID migration is outside this execution.
