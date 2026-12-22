# LuminaGrid — SIM800L Controlled SMS Test & Readiness Plan

## Phase 28 readiness on the installed Node 1 firmware

On November 23, 2026, COM8 reported `node=node001`, `sid=1`, `sms=DISARMED`, `smsTo=UNSET`, and `gprs=DISARMED`. Phase 25 implements `PROV_SMS`, `CLEAR_SMS`, and the one-shot `SMS_TEST`. The prepared Phase 27 PowerShell runner passed a syntax check. Phase 28 provisioned zero recipients and sent zero messages.

The operator will supply one authorized E.164 recipient locally and approve transmission separately. At that session, check COM8 `STATUS`, the saved calibration, and both disarmed flags before provisioning. The prepared runner requires both `-AuthorizedRecipientE164` and `-ExecuteAuthorizedSmsTest`. Pass the locally entered number in memory and keep it out of shell history and logs. The runner provisions that recipient, checks the disarmed flags, sends one `SMS_TEST`, and reads the final `STATUS`. Record the modem's numeric `mr`, error and final flags. Record handset receipt independently, since a message reference confirms SMS center acceptance.

The prepared runner is stored on the validation PC. [run-phase27-sms-test.ps1](<C:/Users/ASUS/.gemini/antigravity/brain/1909b3c3-1c15-4953-b19a-09119e5ef063/scratch/run-phase27-sms-test.ps1>).

## Historical Phase 23A planning notes

The following audit and proposed changes describe the earlier firmware.

### 1. SIM800L SMS Subsystem Audit (Phase 23A Firmware)

| Capability | Current Status | Firmware Location & Gap |
|---|---|---|
| Automatic fault SMS triggers | **Implemented (default DISARMED)** | `LocalRelayController.h` (`LocalFaultAndSmsMonitor::processTransition`) fires only on transitions into `POWER_FAULT`, `BULB_FAULT`, or post-fault `NORMAL` (`STREETLIGHT RESTORED`), guarded by `2000 ms` optical debounce + `1500 ms` settling + `isSmsStageReady()`. Normal `DAYLIGHT <-> NORMAL` sends zero SMS; `sendTestSmsOnBoot = false`. |
| Recipient authorization | **Partial — `PROV_SMS` command missing** | `PrivateConfigStore.h` reads NVS key `sms_to` and enforces E.164 (`PrivateSmsConfig::valid()`) without printing it to Serial. **Gap:** `handleSerialCommand()` in `LuminaGrid_Phase22N_Standalone_Node.ino` has `SET_FLAG SMS 0/1` but **no `PROV_SMS <+E164>` command** to write `sms_to` into NVS, and `STATUS` does not expose `smsTo=SET/UNSET`. |
| Delivery confirmation | **Partial — SMSC accept (`+CMGS:`) only** | `Esp32Sim800lDriver::smsFinishSend()` waits up to `30 s` for `+CMGS:` (network SMSC acceptance). **Gap:** Does not parse/log the `+CMGS: <mr>` message reference or emit a Serial outcome line on SMS completion/failure; does not implement 3GPP handset delivery status reports (`+CDS:`). |
| Rate limiting / anti-spam | **Missing (retry backoff only)** | `NonBlockingSmsController` bounds failed-send retries (`maxAttempts=3`, `5 s * attempt` backoff) with 1 pending message slot. **Gap:** No inter-SMS cooldown (e.g., `>= 5 min` per fault state) and no rolling hourly/daily SMS cap to protect against load/threshold oscillation near `0.50 A` or `3.0 V`. |
| GPRS / SMS modem coordination | **Implemented (1 prompt-abort gap)** | `Sim800lUartArbitrator` enforces exclusive UART2 (`GPIO16/17`) ownership across `GPRS_DATA`, `SMS_ALERT`, and `MODEM_DIAG`; `NonBlockingSmsController::tick()` runs 1 bounded step per `loop()` slice with `LocalControlKeepAlive`. **Gap:** On `smsBeginSend`/`smsFinishSend` timeout/failure, `0x1B` (ESC) should be transmitted to cancel any half-open `AT+CMGS` prompt before releasing UART2 to GPRS. |
| One-shot operator `SMS_TEST` | **Missing** | No serial command exists to trigger a single bounded operator-approved SMS test while keeping automatic `flag_sms=0`. |

---

### 2. Additions proposed during Phase 23A

Do **not** let this delay Firebase Hosting preview deployment or Node 1 GPRS acceptance. When ready:
1. Add secret-safe `PROV_SMS <+E164>` (writes NVS `sms_to` only if valid E.164, prints `OK:PROV_SMS=SET` without echoing the number) and `CLEAR_SMS` (`OK:PROV_SMS=CLEARED`), plus non-secret `smsTo=SET|UNSET` in `STATUS`.
2. Add bounded one-shot `SMS_TEST` command:
   - Requires `sms_to` set in NVS, works **even while `flag_sms=0`** (keeping automatic fault SMS strictly disarmed).
   - Acquires `UartOwner::MODEM_DIAG`, verifies `AT+CPIN?` + `AT+CREG?`, sends **exactly one** bounded message (`LUMINAGRID TEST NODE 1 - CONTROLLED VERIFICATION`), captures `+CMGS: <mr>`, sends `0x1B` (ESC) on prompt/send timeout, releases UART2, and emits `SMS_TEST:ok=YES|NO,mr=<id>,err=<status>`.
3. Add rate limiting inside `NonBlockingSmsController` before ever enabling `SET_FLAG SMS 1`:
   - Minimum per-SMS cooldown (e.g., `300,000 ms` = `5 min`) and rolling daily cap (e.g., max `10` automatic SMS / 24 h), verified in `phase22a-native.cpp`.

---

### 3. Procedure proposed during Phase 23A

1. Confirm SIM card (`SMART_Gold`) has active SMS balance/provisioning and `MODEM_CHECK` reports `sim=READY,creg=REGISTERED`.
2. Verify `STATUS` shows `sms=DISARMED`, `gprs=DISARMED`, `benchVerified=true`, and locked calibration untouched (`vDiv=5.0785`, `zeroMv=1579.77`, `sensMvA=128.215`).
3. Provision the single explicitly authorized E.164 recipient via `PROV_SMS <+E164>` (kept out of logs, Git, and CLI history where possible). Confirm `STATUS` shows `smsTo=SET,sms=DISARMED`.
4. Execute **exactly one** `SMS_TEST` command.
5. Verify:
   - Serial logs `SMS_TEST:ok=YES,mr=<numeric_ref>,err=NONE`.
   - Operator physically confirms receipt of the single test SMS on the authorized handset.
   - `STATUS` still reports `sms=DISARMED` and `gprs=DISARMED`.
   - Follow-up `PREVIEW_ONCE` still completes cleanly (confirming SIM800L UART2 returned cleanly from SMS text mode to GPRS TCP/IP toolkit).
6. Keep `SET_FLAG SMS 0` (`DISARMED`) until explicit production activation approval.
