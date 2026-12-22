# SID 3/4 production qualification preflight stop

Approval reference `FOUR-NODE-LIVE-20261130-NODE34-01`. Run ID `four-node-node34-20261130-01`. Preflight stopped at approximately 01:05 Manila on November 30.

COM8 returned `node003 / SID 3`, `benchVerified=true`, `zeroCal=DONE`, HMAC set, endpoint valid, and GPRS and SMS disarmed. Its active calibration was `vDiv=5.1937`, `zeroMv=815.00`, and `sensMvA=38.495`. The accepted run reference is `5.2642 / 810.12 / 37.041`. The mismatch failed the physical gate. No reload followed, so persistence of the reported values is unknown. The preflight did not open COM9. Direct evidence is `prelive-node3-20261130-010502.log`.

The independent protected replay snapshot passed for all 107 historical request/nonce pairs (101 Node 1, 2 Node 2, 4 Stage 10), with zero missing and frozen source integrity verified. Snapshot folder `history-595a170717db440aa28a1d58e144b13a`.

Production START was never invoked. No activation baseline, permit, or new production ledger was created. Zero telemetry commands, production admissions, and Firebase writes. There was no production runtime to stop. No production telemetry, heartbeat, worker effects or hosted dashboard update was tested. Node 3's accepted cellular recovery remains PASS. The approved calibration reference must be reconciled before live execution.
