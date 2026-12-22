# LuminaGrid — Phase 22E Offline Calibrated-ADC Firmware Candidate & Ingestion Backend

**Status:** Offline candidate only (live GPRS, live SMS, and live Firebase writes default-disabled). **NO firmware flashed. NO COM port accessed. Installed Phase 22D firmware and frozen Phase 22D archive untouched.**

## Owner Hardware Clarification (Node 1 — Phase 22E)

- **Relay Control Mode (`HARDWARE_LDR_CONTROL`):** Node 1's relay `IN` is directly connected to the LDR `DO` in hardware; `GPIO26` is unused (`PIN_UNCONFIGURED`), and `GPIO27` monitors LDR `DO` with `2000 ms` optical debounce + `1500 ms` electrical settling.
- **ACS712 5A Divider (`GPIO35`):** `10 kΩ` (`ACS712 OUT -> GPIO35`), `20 kΩ` (`GPIO35 -> GND`), nominal `5 V` VCC -> divider factor `2/3`, provisional sensitivity **`123.333 mV/A`**, provisional zero **`1666.67 mV`** (`benchVerified = false`).
- **Calibrated ADC Conversion (Arduino-ESP32 `3.3.12`):** Uses `analogSetAttenuation(ADC_11db)` + `analogReadMilliVolts()` (ESP-IDF eFuse Vref line-fitting) across `GPIO34` (15-sample synchronized average) and `GPIO35` (`1000`-sample zero cal, `300`-sample runtime), with saturation guards (`>= 3100 mV` / `< 200 mV` current) and mandatory NVS calibration scheme guard (`cal_adc_scheme = "esp32_efuse_mv_v2"`) rejecting legacy raw-count calibration fail-closed.

| Feature | Phase 22E Status | Details |
|---|---|---|
| **Relay Control Mode (`HARDWARE_LDR_CONTROL`)** | **CONFIRMED & ENABLED (Node 1)** | Hardware LDR `DO` directly drives relay `IN`; `GPIO26` is left completely **UNUSED** (`relayControlPin = PIN_UNCONFIGURED`, zero `pinMode`/`digitalWrite` calls). |
| **LDR Monitoring (`GPIO27`) & Settling Guard** | **PRESERVED + SETTLING GUARD** | Continues monitoring LDR `DO` on `GPIO27` with `2000 ms` optical debounce (`ldrDebounceMs`) **plus** `1500 ms` post-transition electrical settling time (`electricalSettlingMs`) and automatic `gCurrentAccum` + `gVoltageAccum` reset before classifying faults. |
| **Voltage (`GPIO34`) & ACS712 Current (`GPIO35`)** | **PROVISIONAL (`benchVerified = false`)** | Calibrated `analogReadMilliVolts()` (`ADC_11db`, eFuse Vref); voltage divider `5.0`, threshold `3.0 V`; ACS712 5 A (`185 mV/A`, nominal `5 V` VCC) + `10 kΩ / 20 kΩ` divider (`2/3`) -> **`123.333 mV/A`**, nominal zero **`1666.67 mV`** (`~61.7 mV` at `0.50 A` threshold); saturation guards (`>= 3100 mV` rejected; `GPIO35 < 200 mV` rejected; `GPIO34 = 0 mV` allowed for `POWER_FAULT`); NVS scheme version `esp32_efuse_mv_v2` rejects Phase 22D legacy calibration fail-closed. |
| **4-State Faults & Non-Blocking SIM800L SMS** | **PRESERVED (default-disabled)** | `DAYLIGHT`, `NORMAL`, `POWER_FAULT`, `BULB_FAULT`; `NonBlockingSmsController` (`AT+CMGF=1`, `AT+CMGS`) for `POWER FAULT`, `BULB FAULT`, and `STREETLIGHT RESTORED` coordinated via `Sim800lUartArbitrator`. |
| **SIM800L GPRS + BearSSL TLS 1.2 + Phase 7 HMAC** | **COMPLETED (default-disabled)** | `Sim800lGprsTelemetrySink` + `Esp32Sim800lDriver` (`TinyGsm 0.12.0` + `ESP_SSLClient 3.1.3` CA DER SHA-256 + X.509 time + SNI/hostname verification) + `UtcClockSynchronizer` (`AT+CCLK?` NITZ, rejects `uptime-*`). |
| **Minimum Authenticated Ingestion Backend** | **COMPLETED (default-disabled)** | `src/phase22-ingestion-backend.cjs` + `config/phase22-backend.disabled.json` bridging Phase 7 HTTPS `/v1/telemetry` & SQLite `Ledger`/`Engine` to `sensor_reading/{sid}/{reading_id}` and `streetlight/{sid}/last_seen` under existing `luminagrid-cf8c4` Rules. |

## Four-Node Configuration Matrix

| Field | Node 1 (`node001`/`1`) | Node 2 (`node002`/`2`) | Node 3 (`node003`/`3`) | Node 4 (`node004`/`4`) |
|---|---|---|---|---|
| **Offline Compile** | **PASS (Deployable Candidate)** | **PASS (Provisional)** | **FAIL-CLOSED (`#error`)** | **FAIL-CLOSED (`#error`)** |
| **Active GPIOs (V / I / LDR / UART)** | `34 / 35 / 27 / 16,17` (`GPIO26` unused) | `34 / 35 / 27 / 16,17` (`GPIO26` unused) | Unconfigured (`-1`) | Unconfigured (`-1`) |
| **Relay Control Mode** | `HARDWARE_LDR_CONTROL` (`GPIO26` unused) | `HARDWARE_LDR_CONTROL` (`GPIO26` unused) | `UNCONFIGURED` | `UNCONFIGURED` |
| **Debounce + Electrical Settling** | `2000 ms + 1500 ms` | `2000 ms + 1500 ms` | Unconfigured | Unconfigured |
| **SIM800L Baud** | `9600` | `115200` | `0` (unconfigured) | `0` (unconfigured) |
| **Cellular APN** | `"internet"` (Smart) | `""` (unverified) | `""` (unverified) | `""` (unverified) |
| **Auth Key Ref** | `nvs:lg22/node001/hmac_v1` | `nvs:lg22/node002/hmac_v1` | `nvs:lg22/node003/hmac_v1` | `nvs:lg22/node004/hmac_v1` |

*Node 5 is a demonstration database record only and fails closed at compile time and runtime.*
