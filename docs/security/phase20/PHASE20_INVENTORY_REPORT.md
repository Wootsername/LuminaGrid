# LuminaGrid Phase 20 inventory and backup report

**HARDWARE UPLOAD: BLOCKED.** The Phase 20B same-session pair matched by SHA-256, and the owner verified normal boot afterward. Firmware restoration remains **NOT VERIFIED**. New expenditure was PHP 0.

| Item | Status and evidence |
| --- | --- |
| Physical Node 1 identity, selected COM port and connection | **OWNER CONFIRMED.** The physical Node 1 board is on COM8. Windows enumerated a Silicon Labs CP210x USB-to-UART bridge at that port. |
| Latest owner photograph and spare availability | **OWNER CONFIRMED.** The photograph shows the same physical Node 1 on COM8. A separate sufficiently matching spare remains **NOT VERIFIED**. Path B applies. [Phase 20E localhost preflight](PHASE20E_LOCAL_PREFLIGHT_REPORT.md) |
| Board chip model/revision and SPI flash | **VERIFIED by flash-ID.** ESP32-D0WD-V3, revision v3.1. SPI flash is 4 MB (4,194,304 bytes), manufacturer `0x68` and device `0x4016`. |
| Normal boot after flash-ID | **VERIFIED BY OWNER OBSERVATION.** Serial Monitor on COM8 at 115200 baud showed flash boot, application startup, and the SIM800L `POWER_CYCLED` prompt. |
| Flash security and ROM readout | **OBSERVED.** The filtered eFuse summary reported flash encryption and Secure Boot V1/V2 disabled, the UART download disable fuse clear, no restriction indicated by the checked download-mode encryption/decryption/cache flags, and no programmed minimum secure version. The firmware anti-rollback policy remains unverified. The ROM loader completed the historical read and both Phase 20B captures. |
| Production source | **VERIFIED unchanged.** SHA-256 `64da03090d2a4604426bdda276a02f55e459fca2a94967b32f895ee1bbe3bdcd`. The historical reused `node003` source is preserved. The owner's physical lab binding remains `node001`, sid `"1"`. No matching production app binary or physical partition metadata was found in Phase 19's inspected paths. |
| Lab reference image | **VERIFIED offline.** The original Phase 19 binary still matches its recorded artifact hash and passes Espressif offline image checksum and appended validation hash checks. Its ESP32 header reports 2 MB, DIO and 40 MHz. The Phase 19 single-app build defaults cannot establish the board's flash or current contents. Phase 18 and Phase 19 files remain intact. |
| Physical flash layout and application | **VERIFIED offline.** One valid table at `0x8000`. The bootloader and `ota_0` image passed checksum and appended SHA-256 verification. |
| Boot selection and settings compatibility | **INFERRED** `ota_0` from the captured selectors and the valid app. Actual running slot, runtime rollback policy, and settings compatibility remain **NOT VERIFIED**. |
| Capture A | **COMPLETED.** Private file length was exactly 4,194,304 bytes. Restricted permissions were checked. Duration was 56.2 minutes. |
| Normal boot after Capture A | **VERIFIED BY OWNER OBSERVATION.** Serial Monitor at 115200 baud showed flash boot, the existing application, and the SIM800L `POWER_CYCLED` prompt. |
| Capture B | **NOT PERFORMED.** The measured duration exceeded the time available for the second capture. |
| Two-copy backup integrity | **VERIFIED.** Both Phase 20B reads completed in one ROM session, at exactly 4,194,304 bytes each, with matching SHA-256 digests. |
| Firmware restoration | **NOT VERIFIED.** Actual restoration requires a separate approved demonstration. Physical receipt authentication also remains unverified. |

[Offline inventory](../../../backend/ingestion-phase20/validation/offline-inventory.json), [Synthetic backup verifier results](../../../backend/ingestion-phase20/validation/backup-synthetic-tests.txt), [Prior firmware restore inventory](../phase19/RESTORE_NODE1.md), [Phase 18 isolated lab implementation](../phase18/PHASE18_LAB_IMPLEMENTATION_REPORT.md)

## Remaining gates

1. The owner confirmed the exact physical Node 1 board and COM8. Further COM8 access, ROM entry, and reset require separate owner authorization for a maintenance window.
2. Preserve historical Capture A and the verified Phase 20B pair. Qualify an app-only rollback path against the captured layout and programmed NVS and OTA data before requesting a write.
3. Securely verify the exact known-good app and settings, flash/slot/security compatibility and successful separately approved restoration before any new firmware upload. The later TLS endpoint, one-time key and physical authentication window retain their separate gates.

[Owner checklist](OWNER_CHECKLIST.md), [Read-only inspection](READ_ONLY_NODE1_INSPECTION.md), [Backup and restoration](PRIVATE_BACKUP_AND_RESTORATION.md)

The original Phase 20 preparation added documentation and offline validation. The following sections record subsequent physical observations. [Original-file preservation](../../../backend/ingestion-phase20/validation/preservation-report.json), [Exact new-file manifest](../../../backend/ingestion-phase20/validation/created-files.json)

## Follow-up: owner-observed COM8 application boot

The owner physically confirmed COM8 as Node 1 and observed the board in Arduino Serial Monitor at 115200 baud. After an owner-performed reset following the failed flash-ID attempt, the ESP32 reported SPI_FAST_FLASH_BOOT (boot mode 0x13), loaded its application from flash, and reached the existing SIM800L diagnostic prompt requesting POWER_CYCLED.

- **NORMAL APPLICATION STARTUP: OBSERVED.** Owner-reported Serial Monitor evidence.
- **CONTINUOUS REBOOT LOOP: NOT OBSERVED.** The owner reported that the repeated reset messages stopped and the existing diagnostic firmware boots successfully.
- The unsuccessful first attempt left chip model, revision, and capacity unverified at the time.
- **HARDWARE UPLOAD: BLOCKED.** Firmware restoration is still unverified. Any further COM8 access, reset, flash-ID retry, firmware upload, or Firebase change requires separate owner authorization.

New expenditure for this follow-up: PHP 0.

### Previous flash-ID attempt

The single esptool 5.3.1 attempt used automatic ROM entry with `--before default-reset` and forced `--chip esp32`. The retained command output is `PRECHECK=COM8_CP210X_OK` followed by `QUERY=FAILED_UNEXPECTED_CHIP` and wrapper exit code 6. The wrapper captured the original esptool output in memory but saved only its classification. The exact esptool error text is unavailable.

The wrapper pattern `wrong.*chip` matches both the wrong-boot-mode message and the chip-mismatch message. Offline matching confirmed both cases. A wrong-boot-mode report is emitted after failed serial synchronization and boot-banner inspection. Esptool has a distinct message for confirmed download mode with no sync reply, and chip-family validation runs after synchronization. **Cause: UNDETERMINED.** The retained result cannot establish the boot mode, synchronization outcome, or detected chip family for that attempt. The owner observed normal flash boot at a later reset. [Esptool 5.3.1 boot and synchronization checks](https://github.com/espressif/esptool/blob/v5.3.1/esptool/loader.py#L703-L751), [chip validation](https://github.com/espressif/esptool/blob/v5.3.1/esptool/loader.py#L849-L919)

### Successful manual-ROM flash-ID retry

After the owner entered ROM mode with BOOT/EN, one authorized esptool 5.3.1 `flash-id` invocation on COM8 used `--chip auto`, `--before no-reset`, `--after no-reset`, and `--no-stub`. It exited 0 with empty stderr and reported ESP32-D0WD-V3 revision v3.1 and 4 MB SPI flash. Esptool left the board in ROM mode.

The owner manually returned Node 1 to normal boot. Arduino Serial Monitor at 115200 baud showed `boot:0x13 (SPI_FAST_FLASH_BOOT)`, application startup, and the SIM800L `POWER_CYCLED` prompt.

- **NORMAL BOOT AFTER FLASH-ID: VERIFIED BY OWNER OBSERVATION.**
- **FIRMWARE BACKUP: NOT VERIFIED.**
- **FIRMWARE RESTORATION: NOT VERIFIED.**
- **HARDWARE UPLOAD: BLOCKED.**

## Capture A and subsequent normal boot

On November 19, 2026, the approved manual ROM session on COM8 ran esptool 5.3.1 at 115200 baud with `--no-stub`. Capture A completed in **56.2 minutes**, with a verified length of **4,194,304 bytes**. The runner checked the saved file's restrictive ACL. A second read could not fit before the **7:42 PM Manila** hard stop, so Capture B was never started and no pairwise digest comparison was performed. The reader exited and released COM8.

The owner then tapped EN/RESET with BOOT released. Arduino Serial Monitor at 115200 baud showed `boot:0x13 (SPI_FAST_FLASH_BOOT)`, the existing diagnostic application startup, and the SIM800L `POWER_CYCLED` prompt.

- **CAPTURE A: COMPLETED, EXACTLY 4,194,304 BYTES.**
- **CAPTURE A DURATION: 56.2 MINUTES.**
- **NORMAL BOOT AFTER CAPTURE A: VERIFIED BY OWNER OBSERVATION.**
- **CAPTURE B: NOT PERFORMED.**
- **TWO-COPY BACKUP INTEGRITY: NOT VERIFIED.**
- **FIRMWARE RESTORATION: NOT VERIFIED.**
- **HARDWARE UPLOAD: BLOCKED.**

Capture A is preserved in the approved private folder. The next verification proposal keeps this historical capture and uses fresh filenames for a pair taken in one uninterrupted ROM session. Any physical read requires a new owner-approved window and confirmation that Serial Monitor is closed and manual ROM entry is complete. [Private verification plan](PRIVATE_BACKUP_AND_RESTORATION.md)

## Offline evidence and next-session preparation

The historical Capture A was checked with a read-only file handle. Its exact length was **4,194,304 bytes**. SHA-256 was computed over the complete file and kept out of the report and tool output. The length and write timestamp were unchanged. The two proposed new capture names were checked and were unused.

This check records the historical file's length and a local digest computation. The next pair will use two new files from the same uninterrupted ROM session for its integrity verdict. Physical partition layout, active firmware slot, firmware restoration, and physical receipt authentication remain **NOT VERIFIED**. The proposed 150-minute window and manual ROM entry await separate owner authorization. [Sequential verification and offline image review](PRIVATE_BACKUP_AND_RESTORATION.md)

## Phase 20B verified pair and normal boot

The two fresh independent esptool 5.3.1 ROM-only reads completed at 115200 baud in one uninterrupted session. The first took **56.1 minutes** and the second **56.2 minutes**. Both exited 0 and passed the exact-length and restrictive file-permission checks. Local SHA-256 comparison matched at **9:52:21 PM Manila time**, within the authorized November 19, 2026 window. Historical Capture A was preserved separately.

The owner then manually returned physical Node 1 to normal boot. Serial Monitor at 115200 baud showed `boot:0x13 (SPI_FAST_FLASH_BOOT)`, existing diagnostic startup, and the SIM800L `POWER_CYCLED` prompt.

- **TWO INDEPENDENT 4,194,304-BYTE FLASH CAPTURES: VERIFIED.**
- **SAME-SESSION SHA-256 COMPARISON: MATCH.**
- **NORMAL BOOT AFTER VERIFIED BACKUP: VERIFIED BY OWNER OBSERVATION.**
- **FIRMWARE RESTORATION: NOT VERIFIED.**
- **HARDWARE UPLOAD: BLOCKED.**

The offline assessment verified the captured partition map and image structure. It infers `ota_0` from the captured selector records and valid app. The running slot and restoration remain unverified. [Phase 20B restoration feasibility](RECOVERY_FEASIBILITY_REPORT.md)
