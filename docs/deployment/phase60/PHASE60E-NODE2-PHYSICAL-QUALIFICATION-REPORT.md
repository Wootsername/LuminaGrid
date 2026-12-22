# Phase 60E: Node 2 Physical Qualification Closeout & Frozen Hardware/Calibration Record

**Completion Date (Local):** 2026-11-27 (UTC `2026-11-27T14:12:16Z`)  
**Target Device:** Node 2 (`node002`, `deviceId = lg22-node002`, `sid = 2`, `streetlight_id = 2`, Pole `P-002`, MAC `0c:b8:15:e5:f5:5c`, ESP32-D0WDQ6 rev v1.0)  
**Firmware:** Preserved Phase 60A (`docs/deployment/phase60/node2-phase60a-app.bin`, **zero firmware modifications or flashing**)  
**Qualification Status:** **PASSED (`100 / 100` consecutive physical state samples across all 5 states) — HARDWARE & CALIBRATION FROZEN**

---

## 1. Mandatory Hardware & Preservation Attestation

Node 2 passed full physical qualification **strictly under Node 1's validated power architecture**:
- **No buck converter** introduced.
- **No additional power supply** introduced (ACS712 powered directly from the existing `ESP32 5V` supply).
- **No new hardware components** added.
- **No firmware modifications or flashing** performed (Phase 60A binary untouched).
- **No fault threshold adjustments** (`V < 3.00 V` → `POWER FAULT`; `V >= 3.00 V && I < 0.50 A` → `BULB FAULT` preserved verbatim).
- **Node 1 untouched** (`NODE1_PHASE59_ACTIVE=False`), Firebase RTDB untouched, GitHub `origin/codex/team-ready` (`a65104078e103cbdd788e9bfdcbd60bd62c1956c`) untouched, and **GSM telemetry & SMS remain DISARMED** (`gprs=DISARMED`, `sms=DISARMED`).

---

## 2. Root Cause & Existing-Wiring Corrections (Aligned to Node 1 Reference)

1. **ACS712 Divider Alignment (Stage B):** Swapped the existing `20 kΩ` / `10 kΩ` (`1/3`, `0.345`) reversed divider on `ACS712 OUT -> GPIO35 -> GND` to Node 1's validated **`10 kΩ` series (`OUT -> GPIO35`) / `20 kΩ` ground (`GPIO35 -> GND`) (`2/3`, `0.667`)** orientation:
   - Shifted zero-current `GPIO35` from ESP32 `ADC_11db`'s lower nonlinear knee (`761 mV` raw / `0.870 V` DMM) into the linear mid-band (`1650.9 mV` raw / `~1.67 V` nominal).
   - Doubled effective current sensitivity from `44.616 mV/A` to **`90.986 mV/A`** and cut short-term daylight ADC noise from $\sigma = 3.72\text{ mV}$ to **$\sigma = 0.97\text{ mV}$**.
2. **Load Polarity Alignment (Stage C):** Confirmed `POSITIVE` load polarity matching Node 1 (`iMv` rises from `1650.90 mV` unloaded to `1785.28 mV` loaded, `+134.38 mV`).
3. **Voltage-Sensor Tap Verification (Stage A):** Confirmed voltage sensor (`GPIO34`) detects switched supply (`11.67 V` loaded / `12.00–12.08 V` unloaded) with the bulb disconnected downstream of the voltage tap.
4. **Zero-Load Stability Proof (Stage D):** Daylight zero-load mean (`1650.90 mV`, $\sigma = 0.97\text{ mV}$, `n = 26`) vs. nighttime relay-ON isolated-bulb mean (`1653.80 mV`, $\sigma = 1.29\text{ mV}$, `n = 32`, `V = 12.08 V`): **`+2.90 mV` day/night delta** (well below the `< 5 mV` stability target).

---

## 3. Frozen Node 2 Calibration Constants & Reboot Persistence (Stage E)

| Parameter | Value | Verification Source |
| :--- | :--- | :--- |
| **Independent DMM Reference (`V` / `I` / `W`)** | `11.67 V` / `1.50 A` / `17.505 W` | Fresh Stage E2 multimeter readings |
| **Daylight Zero (`CAL_ZERO CONFIRM_OFF`)** | **`zeroMv = 1649.22 mV`** | `OK:ZERO_CAL_DONE_MV=1649.22` (`LDR=0`, `V=0.00 V`) |
| **Voltage Divider Ratio (`CAL_VOLT 11.67`)** | **`vDiv = 5.1135`** | `OK:CAL_VOLT_RATIO=5.1135` |
| **Current Sensitivity (`CAL_CURR 1.50`)** | **`sensMvA = 90.986 mV/A`** | `OK:CAL_CURR_SENS_MVA=90.986` |
| **NVS Persistence (`SAVE_CAL`)** | `benchVerified = true`, `zeroCal = DONE` | `OK:CALIBRATION_SAVED_BENCH_VERIFIED=true` |
| **Pre-Save Verification (`n = 20` `DIAG`)** | `V = 11.66 V` (`-0.12%`), `I = 1.502 A` (`+0.11%`), `W = 17.50 W` (`-0.01%`) | `20/20` `NIGHT - NORMAL` (PASS, within `±5%`) |
| **Controlled Reboot (`RTS`-only, `DTR=false`)** | Boot banner `NODE 2`, `CALIBRATION : VERIFIED`, `SMS : DISARMED`, `GPRS : DISARMED` | `POST_REBOOT_STATUS` matched saved NVS verbatim |
| **Post-Reboot Verification (`n = 20` `DIAG`)** | `V = 11.64 V` (`-0.22%`), `I = 1.508 A` (`+0.54%`), `W = 17.56 W` (`+0.31%`) | `20/20` `NIGHT - NORMAL` (PASS) |

**Frozen Status Line:**
`PHASE22D_STATUS:node=node002,sid=2,relayMode=HARDWARE_LDR_CONTROL,gpio26=UNUSED,diag=OFF,sms=DISARMED,smsTo=SET,gprs=DISARMED,hmacKey=SET,endpoint=VALID,benchVerified=true,zeroCal=DONE,vDiv=5.1135,zeroMv=1649.22,sensMvA=90.986,diagRaw=OFF,preview=OFF`

---

## 4. Complete 100-Sample Stage F Physical Qualification Matrix

| # | Physical State | Samples (`DIAG` / `RAW`) | `LDR` / `settling` | Voltage `V` (Mean / Min–Max) | Current `I` (Mean / Min–Max / $\sigma$) | Power `W` | Mean `iMv` (Min–Max / $\sigma$) | Classification | Verdict |
| :---: | :--- | :---: | :---: | :--- | :--- | :---: | :--- | :---: | :---: |
| **F1** | **Daylight** | `20` / `21` | `0` / `0` | `0.00 V` (`0.00–0.00`) | `0.0422 A` (`0.001–0.071`, `0.0200`) | `0.00 W` | `1653.06 mV` (`1649.3–1655.7`, `1.82`) | `20/20` `DAYLIGHT` | **PASS** |
| **F2** | **Nighttime Normal (Post-Reboot)** | `20` / — | `1` / `0` | `11.64 V` (`11.34–11.87`, `-0.22%`) | `1.508 A` (`1.475–1.544`, `+0.54%`) | `17.56 W` (`+0.31%`) | `1786.44 mV` (`1783.4–1789.7`) | `20/20` `NIGHT - NORMAL` | **PASS** |
| **F3** | **Bulb Fault (Bulb Open)** | `20` / `21` | `1` / `0` | `12.00 V` (`11.81–12.13`) | `0.0630 A` (`0.023–0.111`, `0.0186`) | `0.76 W` | `1654.94 mV` (`1651.3–1659.3`, `1.69`) | `20/20` `BULB FAULT` | **PASS** |
| **F4** | **Power Fault (`12 V` Off)** | `20` / `21` | `1` / `0` | `0.00 V` (`0.00–0.00`) | `0.0647 A` (`0.018–0.116`, `0.0303`) | `0.00 W` | `1655.10 mV` (`1650.9–1659.8`, `2.77`) | `20/20` `POWER FAULT` | **PASS** |
| **F5** | **Fault Recovery** | `20` / `21` | `1` / `0` | `11.61 V` (`11.32–11.86`, `-0.51%`) | `1.4903 A` (`1.452–1.522`, `0.0196`, `-0.65%`) | `17.30 W` (`-1.17%`) | `1784.81 mV` (`1781.3–1787.7`, `1.79`) | `20/20` `NIGHT - NORMAL` | **PASS** |

- **Bulb Fault safety margin:** Maximum zero-load current under `BULB FAULT` was `0.111 A` (`0.389 A` / `77.8%` margin below `0.500 A`).

---

## 5. Archived Evidence Logs & Frozen Binary Hashes

Archived locally under `%LOCALAPPDATA%\LuminaGrid\phase60\stage5a-evidence\` and `%LOCALAPPDATA%\LuminaGrid\phase60\node2-phase60e-freeze-manifest.json`:

| Artifact | Bytes | SHA-256 |
| :--- | :---: | :--- |
| `node2-phase60a-app.bin` (Frozen Node 2 Firmware) | `500,448` | `CA35F98FFF6F9B7DCF24A8085518CDD4176934F366B7D9C727FDB56FC3CACACC` |
| `node1-phase49-ntp-fallback-app.bin` (Frozen Node 1 Firmware) | `500,384` | `A4FAF7A8414078F5323020CE6F2A678401C31A6B9D8C77F771CBF97A5218ABEF` |
| `node1-phase62-combined-app.bin` (Preserved Phase 62C Candidate) | `503,840` | `8F934AEEF6ECB78C592F2F55A95E457E18FB4F27D2F59991AFA9933E2A71B080` |
| `phase60e-stageA-check1.log` (Daylight `2/3` Divider, `n=26`) | `5,862` | `4DCE617373309A71B702CD3EA65D2E62BF3824315DF4547FDEE9E7917F61B85A` |
| `phase60e-stageA-night-isolated-32.log` (Night Loaded Polarity, `n=32`) | `7,131` | `156D6CEC25EDE9566BBAD020BE43EB05860BED4D60C07B6B5F2C72FBD1092191` |
| `phase60e-stageD-night-isolated-32.log` (Night Zero-Load Stability, `n=32`) | `7,131` | `636417EBA73D73420E3125717C41CDD5CCE3B4DA8FC17445DF7773154ABCBD13` |
| `phase60e-stageE1-cal-zero.log` (`CAL_ZERO CONFIRM_OFF`) | `3,687` | `5AF8624109D79E359A83C14D5280D4F1A3B760BC9A13A5BC247C59C5769BF6C3` |
| `phase60e-stageE2-cal-load.log` (`CAL_VOLT`/`CAL_CURR`/`SAVE_CAL`/Reboot/F2) | `9,914` | `F0549AD9970BF6826D941F0B50966E8F397F4F3B5289D2D6BF993CD1FB184BF0` |
| `phase60e-stageF-daylight.log` (F1 Daylight, `n=20`) | `7,834` | `0BC2A7BF8AEF50604402BAB0DDAD28B5BB029919FEBD3E70DDC806E2D49274B4` |
| `phase60e-stageF-bulb_fault.log` (F3 Bulb Fault, `n=20`) | `8,038` | `B6DB12CE6DCE5B36C576A301CEABC1067813D4A94676AFDCEB808902605EDF97` |
| `phase60e-stageF-power_fault.log` (F4 Power Fault, `n=20`) | `7,831` | `5576B0025C0E58E5CD642C0828D50C4EC87D62C002FD531C9B7DE64FEC766879` |
| `phase60e-stageF-fault_recovery.log` (F5 Fault Recovery, `n=20`) | `8,138` | `6EDE1DE2A26AFC6584D32607993D3596B03062DFD9D06E868486D43C2F29556D` |
