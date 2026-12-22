# LuminaGrid — Post-Exhibit Dual-Zero Current Calibration Plan (NOT DEPLOYED)

**Date:** December 17, 2026  
**Status:** Design & Investigation Plan Only (Zero firmware modified or flashed before exhibit)

## 1. Confirmed Hardware Observation (Nodes 3 & 4 PCBs)

Measured raw ESP32 ADC (`GPIO35`, 300-sample average via `DIAG RAW`) under identical 12 V power configurations:

| Operating State | Node 3 (`P-003`) `iMv` | Node 4 (`P-004`) `iMv` |
|---|---|---|
| Daytime (`LDR=0`, Relay OFF, `0 A`) | `1555.3 mV` | `1433.1 mV` |
| Nighttime (`LDR=1`, Relay ON, Bulb Disconnected `0 A`) | `1598.0 mV` (`+42.7 mV` step) | `1487.2 mV` (`+54.1 mV` step) |
| Nighttime (`LDR=1`, Relay ON, Bulb ON `~1.30 A`) | `1657.5 mV` (`+59.5 mV` load Δ) | `1542.0 mV` (`+54.8 mV` load Δ) |

### Root Cause of Bulb Fault Limitation Under Single-Zero Calibration
- Current firmware (`SensorCalibration.h`) computes `I = fabsf(iAdcMv - zeroMv) / sensMvA` using a single `zeroMv` captured with `LDR == 0` (relay OFF).
- Because energizing the relay shifts `GPIO35` upward by `+42.7 mV` (Node 3) / `+54.1 mV` (Node 4) even with zero bulb current, `CAL_CURR` incorporates that step into `sensMvA` (`72.48 mV/A` / `83.93 mV/A` instead of true load slope `~42–46 mV/A`).
- Consequently, disconnecting the bulb at night leaves `+42.7..+54.1 mV` above `zeroMv`, producing `0.59–0.65 A` (`> 0.50 A` Bulb Fault threshold).

## 2. Pre-Deployment Electrical Investigation (Required First)

Before writing or flashing dual-zero firmware, physically isolate the cause of the `+43–54 mV` relay-ON DC shift on the PCB:
1. Measure ACS712 `VCC` (vs ESP32 GND) and `ACS712 GND` (vs ESP32 GND) with relay OFF vs. relay ON (bulb disconnected).
2. Measure ESP32 `GPIO35` directly with a multimeter vs. ESP32 `DIAG RAW` `iMv` to separate true analog voltage shift from ADC1 adjacent-channel crosstalk (`GPIO34` jumping `0 V → 2.3 V`).
3. Inspect PCB routing for shared relay-coil / 12 V voltage-divider ground return impedance or relay-coil magnetic coupling into the ACS712 Hall sensor.
4. Fix any hardware ground-return or rail-coupling defect on the PCB first if practical.

## 3. Dual-Zero Calibration Firmware Design (If PCB Step Remains)

1. **Dual Independently Measured Zero References (Persisted in NVS & Signed HMAC Registry):**
   - `zeroDayMv`: Captured with `LDR == 0` (relay OFF, bulb OFF) via `CAL_ZERO CONFIRM_OFF`.
   - `zeroNightMv`: Captured with `LDR == 1` (relay ON, bulb physically disconnected, `V >= 3.0 V` confirmed) via an explicit guarded `CAL_ZERO_NIGHT CONFIRM_BULB_DISCONNECTED` command.
2. **Current Sensitivity Calculation (`CAL_CURR`):**
   - Compute `sensMvA = fabsf(iAdcMv_bulbON - zeroNightMv) / multimeterAmps` strictly relative to the relay-ON unloaded baseline (`zeroNightMv`), restoring the true `~42–46 mV/A` load slope.
3. **Runtime Current Conversion (`SensorCalibration.h`):**
   - Select `activeZeroMv = (stableAmbient == 1) ? cal.acs712ZeroNightMv : cal.acs712ZeroDayMv`.
   - Preserve exact fault thresholds (`3.0 V` Power Fault, `0.50 A` Bulb Fault) with zero artificial clamping.
4. **Validation Acceptance Gate (All 4 Conditions Required Before Deployment):**
   - Daytime (`LDR=0`, relay OFF): `I <= 0.05 A`, `status = Active`.
   - Nighttime loaded (`LDR=1`, bulb ON): `V` and `I` within `±5%` of multimeter, spread `<= 0.25 V / 0.10 A`, `status = Active`.
   - Nighttime Bulb Fault (`LDR=1`, 12 V ON, bulb disconnected): `V >= 3.0 V`, `I <= 0.05 A` (`<< 0.50 A`), `status = Faulty` + `Bulb Fault` SMS + automatic recovery on reconnect.
   - Nighttime Power Fault (`LDR=1`, 12 V OFF): `V < 3.0 V`, `status = Faulty` + `Power Fault` SMS + automatic recovery on restore.
5. **Additional Post-Exhibit Firmware Improvements (From Dec 17 Audit):**
   - Sample voltage and current synchronously across the same averaging window (eliminates `0.00 V / 0.75 A` hot-unplug skew).
   - Enable Phase 62B multi-sample fault confirmation (3 samples) / restoration persistence (5 samples) and 5 s post-modem settling hold.
