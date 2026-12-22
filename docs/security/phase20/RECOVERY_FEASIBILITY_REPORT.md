# LuminaGrid Phase 20B restoration feasibility

**Two-copy backup integrity is VERIFIED. Firmware restoration is NOT VERIFIED. HARDWARE UPLOAD: BLOCKED.** The two independent ROM-only captures each contain exactly 4,194,304 bytes and matched by SHA-256 in the same uninterrupted session. On the owner's subsequent reset, Serial Monitor at 115200 baud showed `boot:0x13 (SPI_FAST_FLASH_BOOT)`, diagnostic application startup, and the SIM800L `POWER_CYCLED` prompt. Normal startup is **VERIFIED BY OWNER OBSERVATION**. [Phase 20 inventory](PHASE20_INVENTORY_REPORT.md)

The offline review rechecked the pair and its private ACLs. It used read-only handles and in-memory parsing of the matching images. It emitted only structural metadata and validation results. Historical Capture A was retained as separate evidence. Its contents were outside this review.

## VERIFIED flash map

A sector-aligned scan of the full capture found one partition table that passed the existing `partition_summary()` MD5, alignment, bounds, and overlap checks at **`0x8000`**. The table entries match the locally installed Arduino-ESP32 3.3.12 `tools/partitions/default.csv` layout. Its last partition ends at `0x400000`, the captured flash boundary. [Offline partition verifier](../../../backend/ingestion-phase20/validation/backup_evidence.py)

| Item | Flash offset | Size | Evidence |
| --- | ---: | ---: | --- |
| Second-stage bootloader | `0x001000` | 24,992 bytes of validated image | ESP32, 4 MB/DIO/80 MHz header, valid checksum and appended SHA-256. |
| Partition table | `0x008000` | 4 KiB sector | Valid ESP-IDF table, including MD5 and bounded entries. |
| NVS | `0x009000` | 20 KiB | Programmed data present. |
| OTA data | `0x00E000` | 8 KiB | Two 4 KiB selector sectors. Both are programmed and their stored sequence CRCs validate. |
| `ota_0` | `0x010000` | 1,280 KiB | Valid 440,320-byte ESP32 app image. Programmed bytes are present beyond the validated image extent. |
| `ota_1` | `0x150000` | 1,280 KiB | No valid ESP app header at the slot start. The slot contains programmed bytes. |
| SPIFFS | `0x290000` | 1,408 KiB | Erased in the captured snapshot. |
| Core dump | `0x3F0000` | 64 KiB | Erased in the captured snapshot. |

The table has no factory app, dedicated PHY-init partition, or dedicated NVS key partition. None of the six entries has the table's encrypted or read-only flag set. The separate read-only eFuse inspection reported flash encryption and Secure Boot V1/V2 disabled. That inspection found no programmed anti-rollback minimum. The bootloader's complete runtime policy remains **NOT VERIFIED**.

## VERIFIED image headers and INFERRED boot selection

The bootloader and `ota_0` application headers identify the classic ESP32 and have revision bounds that include physical silicon v3.1. Both images passed segment bounds, image checksum, and appended SHA-256 verification. Their descriptors report ESP-IDF 5.5.5. The `ota_0` image carries the corroborating `POWER_CYCLED` marker and uses a 4 MB/DIO/80 MHz header. The verified image integrity checks establish captured bytes and format.

Both selector records pass the locally retained ESP-IDF 5.5.5 `bootloader_common_ota_select_valid()` predicate. The first record has the greater sequence. The rules in `bootloader_common_get_active_otadata()` and `bootloader_utility_get_selected_boot_partition()` map that record to **`ota_0`**. `ota_0` is therefore the **INFERRED** boot slot for the captured state, consistent with the only valid captured app and the owner's startup observation. The owner's log does not identify the actual running slot. Runtime confirmation of the active slot and automatic rollback support remain **NOT VERIFIED**.

## Settings and recovery retention

- **Keep the full bootloader, partition table, both selector sectors, and both full OTA slots.** The image checks describe the parsed image extents. Programmed bytes outside the parsed `ota_0` image and in `ota_1` have unverified purpose. Keep their exact original ranges available for a future separately authorized rollback.
- **Retain the entire programmed NVS region.** The image does not establish which SDK, diagnostic, or calibration settings are stored there. No NVS keys, values, credentials, or calibration payloads were decoded. The absence of a dedicated PHY-init partition leaves calibration storage and replay requirements **NOT VERIFIED**.
- **Retain the full verified pair as the recovery source.** SPIFFS and core dump contents were erased in this snapshot. Their table entries and ranges still matter to compatibility. An erased dump partition does not establish the original firmware's panic configuration.

A complete board-specific source for recovery bytes is available. Controlled restoration, including interrupted-write recovery and return to the original app and settings, remains **NOT VERIFIED**.

## Phase 19 laboratory image compatibility

| Check | Status |
| --- | --- |
| Known no-crash-dump build | **VERIFIED offline.** The 403,952-byte artifact matches Phase 19's retained digest. Installed esptool 5.3.1 `image-info` validated its ESP32 header, checksum, and appended digest. Its declared chip-revision range includes v3.1. |
| Physical slot size | **VERIFIED by size.** The artifact fits either 1,310,720-byte slot. It differs from the installed app. |
| Flash and partition settings | **REQUIRES QUALIFICATION.** Phase 19 was built as 2 MB/DIO/40 MHz with a single-app table. The captured board uses 4 MB/DIO/80 MHz and two OTA slots. The generated Phase 19 bootloader, partition table, and full upload set are unsuitable evidence for a reversible app-only test on this layout. |
| Shared NVS behavior | **REQUIRES QUALIFICATION.** The Phase 19 configuration enables Arduino autostart, and the artifact contains the NVS recovery log marker. In the matching Arduino core, `initArduino()` calls `nvs_flash_init()` and can erase the NVS partition on a no-free-pages or newer-format error. App-only placement leaves this startup risk to resolve. |
| Reversible slot selection | **NOT VERIFIED.** `ota_1` is a size-compatible candidate with programmed bytes. Restoring its original contents and the two original selector sectors needs a proven recovery procedure. |

The Phase 19 artifact still represents the offline no-dump profile. The endpoint, TLS identity, grant handoff, and physical authenticated receipt require their existing separate test gates. [Phase 19 SDK and preflight evidence](../phase19/PHASE19_PREFLIGHT_REPORT.md)

## Safest next milestone

Qualify a reversible app-only plan offline before requesting any write to Node 1. Use the captured layout to prepare and validate a board-matched no-dump application candidate. Derive the smallest candidate change set for the alternate slot and an approved reversible selector. Keep `ota_0`, the bootloader, and the partition table outside that set. Account explicitly for the programmed original `ota_1` data, both selector sectors, and the possibility of shared NVS writes during startup.

The plan needs evidence for how it returns to the original boot selection and settings after an interruption or failed lab boot. If a matching spare is already available, a separate owner-authorized rehearsal with synthetic data can test that recovery path without copying Node 1's private image to the spare. A missing or ambiguous recovery path keeps the physical upload blocked. Once restoration is independently verified, review the single controlled HMAC-authenticated HTTPS receipt procedure using the established TLS and one-use grant controls. [Private recovery procedure](PRIVATE_BACKUP_AND_RESTORATION.md), [Physical-test checklist](../phase19/ONE_TEST_CHECKLIST.md)

No device access, flash change, cloud operation, or new expenditure occurred during this assessment. **PHP 0.**
