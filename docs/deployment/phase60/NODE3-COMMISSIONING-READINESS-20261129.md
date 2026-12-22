# Node 3 Commissioning Readiness (read-only preparation, 2026-11-29)

Status: **PREPARED, NOT STARTED.** Nothing was flashed, wired, calibrated, provisioned or activated. COM8 (Node 1) and COM9 (Node 2) were not touched.

## Source state (verified offline)
- `NodeProfiles.h`: `node3UnconfiguredProfile()` carries identity `node003 / lg22-node003 / SID 3` but is **intentionally unconfigured**. It has a compile-time guard for GPIOs, modem baud, relay polarity, calibration and APN.
- Nodes 1 and 2 use `GpioMap{34, 35, 27, UNUSED, 16, 17}` in `HARDWARE_LDR_CONTROL` mode. Node 3 must be confirmed against its real wiring before copying that map.
- An unresolved existing UID-to-SID mapping is recorded in the earlier commissioning audit ([commissioning-checklist.md](file:///c:/Users/ASUS/OneDrive/Desktop/luminagrid-dashboard/docs/deployment/phase57/commissioning-checklist.md), [commissioning-readonly-audit.json](file:///c:/Users/ASUS/OneDrive/Desktop/luminagrid-dashboard/docs/deployment/phase57/commissioning-readonly-audit.json), [PHASE60-COMMISSIONING-PLAN.md](file:///c:/Users/ASUS/OneDrive/Desktop/luminagrid-dashboard/docs/deployment/phase60/PHASE60-COMMISSIONING-PLAN.md)).

## Inputs required from the operator (none can be inferred)
1. Which COM port is Node 3 (current Windows ports: COM4, 5, 6, 7, 8, 9; COM8 = Node 1, COM9 = Node 2). Is it flashed or blank?
2. ESP32 board variant and read-only chip ID / MAC. This resolves the UID-to-SID mapping.
3. Wiring: ADC pins for voltage and current, LDR pin, modem UART pins, relay or no relay.
4. Current sensor variant (ACS712 range) and voltage divider values.
5. SIM800L modem baud (9600 or 115200), SIM and APN. Node 2 uses 115200 and Node 1 uses 9600.
6. Light bulb and LDR setup, as for Nodes 1 and 2.

## Proposed sequence (each step needs its own authorization)
1. Read-only identification: port enumeration, chip ID, current STATUS (if firmware is present). No writes.
2. Fill the Node 3 profile offline and run the native profile-validation tests. Build an isolated candidate. Do not touch the frozen Node 1 and Node 2 sources.
3. Backup the NVS, then app-only flash at `0x10000` (same procedure as Node 1) with a verified rollback.
4. Bench calibration (zero offset, voltage divider and sensitivity) with `benchVerified=true`.
5. Modem and NTP checks, then a bounded staging probe (max 3), against an isolated staging origin.
6. Provision a Node 3 HMAC key (ACL-restricted) and register it in the ingress allowlist. Only SID 3 is added.
7. Production integration of SID 3 only after the above pass, in a separate approved run.

## Constraints carried forward
- Autonomous GPRS and SMS stay DISARMED. SIDs 4 and 5 stay excluded. Frozen fallbacks and ledgers are preserved.
- Node 2 stays on frozen Phase 60F. Node 1 stays on `node1-transport-cand-256b`.
- Nodes 4 and 5: the "four functional nodes" goal needs a fourth board. Its identity is not defined in this workspace (SIDs 4 and 5 are currently excluded).
