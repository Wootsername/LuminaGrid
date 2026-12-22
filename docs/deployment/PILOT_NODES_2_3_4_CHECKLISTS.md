# LuminaGrid — Pilot Nodes 2, 3, and 4 Preparation & Provisioning Checklists

This document tracks per-node hardware profiles, offline compatibility status, fail-closed guards, and separate build/provisioning checklists for **Pilot Nodes 2, 3, and 4**, plus the factual implementation status of **Node 5**.

> **Strict Identity Isolation Rule:** Never copy Node 1's HMAC secret, `deviceId`, `keyId`, `/device_authz/{uid}` account, or NVS calibration (`vDiv`, `zeroMv`, `sensMvA`) onto another board. Every physical board must be provisioned with its own unique credentials and individually bench-calibrated before arming `GPRS ON`.

---

## Pilot Node Matrix (Grounded in `NodeProfiles.h` & `phase22-backend.disabled.json`)

| Node | Slot / SID | Pole Marker | `logicalNode` / `deviceId` | Key ID / NVS Ref | `/device_authz` UID | Documented Pins (V / I / LDR / Relay / SIM800) | SIM800 Baud | Firmware Compile Status | Physical Hardware Status |
|---|---|---|---|---|---|---|---|---|---|
| **Node 1** | `1` / `"1"` | `P-001` | `node001` / `lg22-node001` | `k_node001_v1` / `nvs:lg22/node001/hmac_v1` | `device-node001` | `34 / 35 / 27 / UNUSED(-1) / 16,17` (`HARDWARE_LDR_CONTROL`) | `9600` | **PASS** (`-DLUMINAGRID_NODE_SLOT=1`) | Connected, calibrated & locked (`vDiv=5.0785`, `zeroMv=1579.77`, `sensMvA=128.215`, `benchVerified=true`); staging preview verified |
| **Node 2** | `2` / `"2"` | `P-002` | `node002` / `lg22-node002` | `k_node002_v1` / `nvs:lg22/node002/hmac_v1` | `device-node002` | `34 / 35 / 27 / UNUSED(-1) / 16,17` (`HARDWARE_LDR_CONTROL`) | `115200` (provisional) | **PASS** (`-DLUMINAGRID_NODE_SLOT=2`, `0` warnings) | **NOT YET CONNECTED / NOT PHYSICALLY TESTED** (APN empty & `benchVerified=false` -> fail-closed) |
| **Node 3** | `3` / `"3"` | `P-003` | `node003` / `lg22-node003` | `k_node003_v1` / `nvs:lg22/node003/hmac_v1` | `device-node003` | `UNCONFIGURED (-1)` | `0` (`UNCONFIGURED`) | **FAIL-CLOSED `#error`** (intentional until verified) | **NOT YET CONNECTED / NOT PHYSICALLY TESTED** |
| **Node 4** | `4` / `"4"` | `P-004` | `node004` / `lg22-node004` | `k_node004_v1` / `nvs:lg22/node004/hmac_v1` | `device-node004` | `UNCONFIGURED (-1)` | `0` (`UNCONFIGURED`) | **FAIL-CLOSED `#error`** (intentional until verified) | **NOT YET CONNECTED / NOT PHYSICALLY TESTED** |
| **Node 5** | *(none)* / `"5"` | `P-005` | *(demo DB record only)* | *(rejected)* | *(none)* | *(none)* | *(none)* | **PERMANENTLY REJECTED `#error`** | **Demo database/map record ONLY — NOT a fifth physical pilot node** |

---

## Node 2 Checklist (`node002` / `lg22-node002` / SID `2` / Pole `P-002`)

1. **Physical Hardware & Wiring Verification (Before Powering Telemetry)**
   - [ ] Confirm ESP32 silicon revision & board pinout (30-pin ESP32 + expansion board) and verify physical wiring matches `GpioMap{34, 35, 27, -1, 16, 17}`:
     - GPIO34: voltage divider output (`<= 3.3 V` max)
     - GPIO35: ACS712 current sensor divider output (`<= 3.3 V` max)
     - GPIO27: digital LDR `DO` monitor (`1 = Night`, `0 = Daylight`)
     - Relay `IN`: wired directly to LDR `DO` (`HARDWARE_LDR_CONTROL`, GPIO26 left unused)
     - GPIO16 (ESP32 RX2) <-> SIM800L TX, GPIO17 (ESP32 TX2) <-> SIM800L RX (level-shifted), common GND
   - [ ] Confirm Node 2 SIM800L UART baud rate (profile currently specifies `115200`; if hardware modem is `9600`, update `node2ProvisionalProfile()` in `NodeProfiles.h` before building).
   - [ ] Confirm independent clean 5 V rail for ACS712 and stable 4.0–4.2 V high-current supply for SIM800L (preventing RF-burst sag into GPIO35).

2. **Isolated Build (Separate Binary — Never Flash Node 1 Binary)**
   - [ ] Compile specifically with `-DLUMINAGRID_NODE_SLOT=2` using pinned ESP32 core `3.3.12`, `TinyGSM 0.12.0`, and `ESP_SSLClient 3.1.3`:
     ```powershell
     python backend/ingestion-phase22n/test/compile_phase22_firmware.py 2
     ```
   - [ ] Record exported `.ino.bin` SHA-256 and confirm `STATUS` reports `node=node002,sid=2,sms=DISARMED,gprs=DISARMED,benchVerified=false`.

3. **Unique Credential & Endpoint Provisioning (Separate from Node 1)**
   - [ ] Generate a fresh 32-byte random HMAC key stored under user-ACL-only runtime directory (`node2-hmac.hex`, env `LUMINAGRID_NODE2_HMAC_HEX`). Never reuse Node 1's key.
   - [ ] Create a dedicated Firebase Auth user (`device-node002`) and `/device_authz/{uid}` record with `{ status: "Active", streetlight_key: "2", node_id: "node002" }`.
   - [ ] Provision Node 2 over serial:
     - `PROV_APN <verified_carrier_apn>` (currently empty `""` fail-closed!)
     - `PROV_HMAC <node2_64_hex_key>`
     - `PROV_ENDPOINT <permanent_host_le_48_chars> <root_ca_der_sha256>`
     - `PROV_CA_BEGIN` ... verified sole Root CA PEM ... `PROV_CA_END`
   - [ ] Verify `MODEM_CHECK` (`sim=READY`, `creg=REGISTERED`, `cgatt=ATTACHED`) and one `STAGING_PROBE` (`tls=VERIFIED,http=200,receipt=VERIFIED`).

4. **Independent Bench Calibration (Do Not Copy Node 1 Constants)**
   - [ ] Visually confirm lamp OFF and meter `0.00 A`; run `CAL_ZERO CONFIRM_OFF`.
   - [ ] Measure known ON load with multimeter (`V_meter`, `I_meter`), run `CAL_VOLT` / `CAL_CURR`, verify OFF (`~0.00 A`) and ON stability across cellular TX, then `SAVE_CAL`.
   - [ ] Confirm `STATUS` shows `node=node002,sid=2,zeroCal=DONE,benchVerified=true,hmacKey=SET,endpoint=VALID,gprs=DISARMED`.

---

## Node 3 Checklist (`node003` / `lg22-node003` / SID `3` / Pole `P-003`)

> **Current Guard:** Intentionally **fail-closed at compile time** (`#error Node 3 hardware profile is UNCONFIGURED`) and runtime (`validateHardwareProfile() -> UNCONFIGURED_GPIO`) until physical board inspection is complete.

1. **Physical Hardware Inspection Required Before Unlocking Profile**
   - [ ] Inspect actual Node 3 ESP32 board model, GPIO assignments (voltage ADC1, current ADC1, LDR digital input, relay control mode — `HARDWARE_LDR_CONTROL` vs `ESP32_GPIO_CONTROL` + verified polarity, SIM800L UART2 RX/TX), and verified SIM800L baud rate (`9600` vs `115200`).
   - [ ] Verify ACS712 variant (`5A` vs `20A` vs `30A`) and physical resistor divider ratios on GPIO34 & GPIO35.
   - [ ] Record verified SIM carrier APN.

2. **Profile Activation & Offline Gate**
   - [ ] Populate `node3UnconfiguredProfile()` in `NodeProfiles.h` with verified pins/baud/relay mode while keeping `benchVerified = false` and `provisional = true`.
   - [ ] Remove the slot-3 `#error` guard in `LuminaGrid_Phase22N_Standalone_Node.ino` ONLY after hardware inspection.
   - [ ] Run `phase22a-offline.test.cjs` + `compile_phase22_firmware.py 3` + `phase24-vertical-slice-emulator.test.cjs` before flashing.

3. **Unique Credential, Endpoint & Calibration Provisioning**
   - [ ] Generate unique `node3-hmac.hex` (`k_node003_v1`, `LUMINAGRID_NODE3_HMAC_HEX`) and dedicated Firebase `/device_authz/{uid}` (`streetlight_key: "3"`).
   - [ ] Provision `PROV_APN`, `PROV_HMAC`, `PROV_ENDPOINT`, `PROV_CA_BEGIN..END`; pass `MODEM_CHECK` and `STAGING_PROBE`.
   - [ ] Perform independent multimeter calibration (`CAL_ZERO`, `CAL_VOLT`, `CAL_CURR`, `SAVE_CAL`) and verify pre/post-TX bulb-OFF current before authorizing live writes.

---

## Node 4 Checklist (`node004` / `lg22-node004` / SID `4` / Pole `P-004`)

> **Current Guard:** Intentionally **fail-closed at compile time** (`#error Node 4 hardware profile is UNCONFIGURED`) and runtime (`validateHardwareProfile() -> UNCONFIGURED_GPIO`) until physical board inspection is complete.

1. **Physical Hardware Inspection Required Before Unlocking Profile**
   - [ ] Inspect actual Node 4 ESP32 board model, GPIO wiring (voltage ADC1, current ADC1, LDR input, relay mode & polarity if GPIO-driven, SIM800L UART2 RX/TX), and verified SIM800L baud rate.
   - [ ] Verify ACS712 variant and resistor divider ratios on voltage and current ADC inputs.
   - [ ] Record verified SIM carrier APN.

2. **Profile Activation & Offline Gate**
   - [ ] Populate `node4UnconfiguredProfile()` in `NodeProfiles.h` with verified pins/baud/relay mode (`benchVerified = false`).
   - [ ] Remove the slot-4 `#error` guard in `LuminaGrid_Phase22N_Standalone_Node.ino` ONLY after hardware inspection.
   - [ ] Run `phase22a-offline.test.cjs` + `compile_phase22_firmware.py 4` + `phase24-vertical-slice-emulator.test.cjs` before flashing.

3. **Unique Credential, Endpoint & Calibration Provisioning**
   - [ ] Generate unique `node4-hmac.hex` (`k_node004_v1`, `LUMINAGRID_NODE4_HMAC_HEX`) and dedicated Firebase `/device_authz/{uid}` (`streetlight_key: "4"`).
   - [ ] Provision `PROV_APN`, `PROV_HMAC`, `PROV_ENDPOINT`, `PROV_CA_BEGIN..END`; pass `MODEM_CHECK` and `STAGING_PROBE`.
   - [ ] Perform independent multimeter calibration (`CAL_ZERO`, `CAL_VOLT`, `CAL_CURR`, `SAVE_CAL`) and verify pre/post-TX bulb-OFF current before authorizing live writes.

---

## Node 5 Status (`P-005` / SID `5`)

- **Actual implementation status:** Node 5 exists strictly as a **5th map marker / demo database record** (`streetlight/5`) in the existing Firebase Realtime Database / dashboard map view. It is **NOT** a physical pilot node (the manuscript scope is a **4-node pilot**, Nodes 1–4).
- **Enforced rejections:**
  - Firmware compile time (`LuminaGrid_Phase22N_Standalone_Node.ino`): `#error Node 5 is a demo database record only`
  - Firmware runtime (`NodeProfiles.h`): `slot < 1 || slot > 4` -> `ProfileStatus::INVALID_NODE_SLOT`
  - Backend ingestion (`phase22-ingestion-backend.cjs`): `ALLOWED_PHYSICAL_SIDS = Set(['1', '2', '3', '4'])` -> rejects `sid="5"` with `StorageFault('conflict')`
  - Verified in automated offline & emulator tests (`phase22a-offline.test.cjs`, `phase24-vertical-slice-emulator.test.cjs`, and `compile_phase22_firmware.py`).
