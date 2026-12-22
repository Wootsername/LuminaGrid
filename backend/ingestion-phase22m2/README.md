# LuminaGrid — Phase 22A/22B Four-Node Standalone ESP32 + SIM800L Firmware & Ingestion Backend

**Status:** Offline candidate only (live GPRS, live SMS, and live Firebase writes default-disabled). **NO firmware flashed. NO COM port accessed. Original `LuminaGrid_Firebase_Test.ino` untouched.**

## Owner Hardware Confirmation (`HARDWARE_LDR_CONTROL`)

On November 21, 2026, the owner confirmed that **Node 1's relay `IN` terminal is directly connected to the LDR `DO` terminal in hardware**, as shown in the hardware schematic, and all four physical nodes are assembled.

| Feature | Phase 22B Status | Details |
|---|---|---|
| **Relay Control Mode (`HARDWARE_LDR_CONTROL`)** | **CONFIRMED & ENABLED (Node 1)** | Hardware LDR `DO` directly drives relay `IN`; `GPIO26` is left completely **UNUSED** (`relayControlPin = PIN_UNCONFIGURED`, zero `pinMode`/`digitalWrite` calls), and no `GPIO26` relay polarity verification is required. |
| **LDR Monitoring (`GPIO27`) & Settling Guard** | **PRESERVED + SETTLING GUARD** | Continues monitoring LDR `DO` on `GPIO27` with `2000 ms` optical debounce (`ldrDebounceMs`) **plus** `1500 ms` post-transition electrical settling time (`electricalSettlingMs`) and automatic `gCurrentAccum.reset()` before classifying faults. |
| **Voltage (`GPIO34`) & ACS712 Current (`GPIO35`)** | **PROVISIONAL (benchVerified = false)** | Divider `5.0`, threshold `3.0 V`; physically inspected ACS712 5 A (`185 mV/A` nominal, `5 V` VCC) with **reversed** divider vs. original schematic: `20 kΩ` (`OUT -> GPIO35`) / `10 kΩ` (`GPIO35 -> GND`) -> divider factor `0.333333`, provisional theoretical sensitivity **`61.6667 mV/A` (`0.0616667 V/A`)**, nominal zero **`833.333 mV` (`~0.833 V`)** (`~30.8 mV` at `0.50 A` fault threshold, `~111.0 mV` at `1.80 A`); explicit `ADC_11db` attenuation (`150–2450 mV` linear range); `IncrementalAdcAccumulator` runs `1000`-sample human-confirmed bulb-OFF zero cal + `300`-sample runtime window (`benchVerified = false` until physically measured). |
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
