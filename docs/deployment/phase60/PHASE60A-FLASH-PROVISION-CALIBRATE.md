# Phase 60A - Node 2 Flashing, Backup/Rollback, Provisioning & Calibration Procedure

> **DO NOT EXECUTE UNTIL SEPARATELY AUTHORIZED.**
> All steps below target **Node 2 ONLY** (disconnect Node 1 before connecting Node 2, because both CP210x adapters share `USB\VID_10C4&PID_EA60\0001`).

---

## Stage 3A - Legacy Firmware Backup & Rollback Plan (Before Flashing)

Before writing `node2-phase60a-app.bin` to Node 2, capture a full read-only flash backup of Node 2's current legacy image (requires brief bootloader mode on `COM8` only after authorization):

```powershell
$esptool = "$env:LOCALAPPDATA\Arduino15\packages\esp32\tools\esptool_py\5.3.1\esptool.exe"
$backupDir = "$env:LOCALAPPDATA\LuminaGrid\phase60\node2-legacy-backup"
New-Item -ItemType Directory -Force -Path $backupDir | Out-Null

# 1. Confirm chip & MAC identity (distinct from Node 1)
& $esptool --chip esp32 --port COM8 --baud 460800 chip-id

# 2. Backup partition table (0x8000, 12 KB) and current legacy app0 (0x10000, 1310720 bytes)
& $esptool --chip esp32 --port COM8 --baud 460800 read-flash 0x8000 0x3000 "$backupDir\node2-legacy-partitions.bin"
& $esptool --chip esp32 --port COM8 --baud 460800 read-flash 0x10000 0x140000 "$backupDir\node2-legacy-app0.bin"
Get-FileHash "$backupDir\node2-legacy-*.bin" -Algorithm SHA256
```

**Rollback command (if ever required):**
```powershell
& $esptool --chip esp32 --port COM8 --baud 460800 write-flash 0x10000 "$backupDir\node2-legacy-app0.bin"
```

---

## Stage 3B - Authorized Node 2 Flashing (Preserving NVS / Zero Node 1 Copy)

Verify the candidate hash matches `docs/deployment/phase60/SHA256SUMS.txt`, then flash Node 2 (`EraseFlash=none`):

```powershell
$p60 = "c:\Users\ASUS\OneDrive\Desktop\luminagrid-dashboard\docs\deployment\phase60"
# Verify SHA-256 against SHA256SUMS.txt before flashing
Get-FileHash "$p60\node2-phase60a-*.bin" -Algorithm SHA256

# Full layout flash (bootloader + default 4MB partition table + boot_app0 + Node 2 app0)
& $esptool --chip esp32 --port COM8 --baud 921600 --before default-reset --after hard-reset write-flash -z `
  --flash-mode dio --flash-freq 80m --flash-size 4MB `
  0x1000  "$p60\node2-phase60a-bootloader.bin" `
  0x8000  "$p60\node2-phase60a-partitions.bin" `
  0xe000  "$p60\node2-phase60a-boot_app0.bin" `
  0x10000 "$p60\node2-phase60a-app.bin"
```

Verify post-flash boot banner and `STATUS` on `COM8` (115200 baud):
- Expected identity: `node=node002,sid=2,relayMode=HARDWARE_LDR_CONTROL,gpio26=UNUSED,sms=DISARMED,gprs=DISARMED,benchVerified=false`.

---

## Stage 3C - Secure Local Credential & NVS Provisioning (No Password Logging)

1. **Reuse existing Node 2 Firebase Authentication account (`AUTxrmpmUka9R9w0SX42AlMdAc42`) — DO NOT create a new account or change its password:**
   - Run an interactive prompt (using `Read-Host -AsSecureString` so the password is **never echoed to console or PowerShell history**) that copies `apiKey` from `node1-firebase-auth.json`, writes `%LOCALAPPDATA%\LuminaGrid\phase22n\runtime\node2-firebase-auth.json` with `{ apiKey, expectedUid: "AUTxrmpmUka9R9w0SX42AlMdAc42", deviceEmail, devicePassword }`, restricts file ACL to current user only, and validates sign-in + JWT `sub == AUTxrmpmUka9R9w0SX42AlMdAc42` with zero database writes.
2. **Generate a unique 32-byte Node 2 HMAC secret (NEVER reuse `node1-hmac.hex`, NEVER copy Node 1 NVS):**
   - Generate 32 cryptographically random bytes into `%LOCALAPPDATA%\LuminaGrid\phase22n\runtime\node2-hmac.hex` (restrict ACL to current user, verify it differs from `node1-hmac.hex`, never print secret to stdout).
3. **Provision Node 2 private NVS over Serial (while `GPRS=0`, `SMS=0`):**
   - Send `PROV_HMAC <64-hex-from-node2-hmac.hex>` (secret-safe; never logged).
   - Send `PROV_ENDPOINT api.luminagridph.com api.luminagridph.com` + `PROV_CA_SHA256 <sha256>` + `PROV_CA_PEM` (using the same `%LOCALAPPDATA%\LuminaGrid\phase22n\runtime\tunnel-root-ca.pem`).
   - Send `PROV_SMS <E.164 recipient>` (kept private, never logged).
   - Send `STATUS` -> confirm `hmacKey=SET,endpoint=VALID,smsTo=SET,gprs=DISARMED,sms=DISARMED,benchVerified=false`.
4. **Verify SIM800L physical baud rate (115200 vs 9600) & connectivity:**
   - Send `MODEM_CHECK`. If `at=OK,sim=READY,creg=REGISTERED,cgatt=ATTACHED`, 115200 baud and Smart APN `internet` are confirmed. (If `at=TIMEOUT`, verify SIM800L power and whether Node 2's SIM800L is actually configured for `9600` baud before proceeding.)

---

## Stage 4 - Independent Multimeter Bench Calibration (Node 2 Only)

1. **Inspect raw ADC & divider orientation (daylight / bulb OFF):**
   - Uncover LDR so hardware relay opens and bulb is **visually OFF** (verify 0 A with multimeter).
   - Send `DIAG RAW ON` -> check `iMv`:
     - `~1600–1700 mV` confirms **10k (OUT→GPIO35) / 20k (GPIO35→GND)** divider (`2/3`).
     - `~800–860 mV` indicates **20k (OUT→GPIO35) / 10k (GPIO35→GND)** reversed divider (`1/3`).
   - Send `DIAG RAW OFF`.
2. **Bulb-OFF ACS712 zero calibration:**
   - With bulb confirmed OFF, send `CAL_ZERO CONFIRM_OFF` -> wait for `OK:ZERO_CAL_DONE_MV=<value>`.
3. **Voltage & current load calibration:**
   - Cover LDR so hardware relay closes and Node 2's bulb illuminates steadily (`NIGHT - NORMAL`).
   - Measure actual supply voltage with multimeter (`V_meter`), send `CAL_VOLT <V_meter>` -> confirm `OK:CAL_VOLT_RATIO=...`.
   - Measure actual bulb current with multimeter (`I_meter`), send `CAL_CURR <I_meter>` -> confirm `OK:CAL_CURR_SENS_MVA=...`.
   - Send `SAVE_CAL` -> confirm `OK:CALIBRATION_SAVED_BENCH_VERIFIED=true`.
   - Send `STATUS` -> verify `node=node002,sid=2,benchVerified=true,zeroCal=DONE,gprs=DISARMED,sms=DISARMED` and record Node 2's exact measured `vDiv`, `zeroMv`, `sensMvA`.

---

## Stage 5 & 6 - Physical States, NTP & Staging Probe (Zero Firebase Writes)

1. Physically test `DAYLIGHT`, `NIGHT - NORMAL`, `BULB FAULT`, and `POWER FAULT` via `DIAG ON` (verify debounce + 1500 ms settling + accurate classification).
2. Run `NTP_TEST` -> verify `utcSynced=YES`, `NTP_TEST_SAPBR_CLOSED:YES`, wait `20 s`.
3. Register `lg22-node002` in staging probe verification (upon separate approval) and run `STAGING_PROBE` -> verify `tls=VERIFIED,http=200,receipt=VERIFIED` with `0` Firebase RTDB writes.
