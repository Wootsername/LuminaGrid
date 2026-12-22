# LuminaGrid Phase 20C offline firmware and recovery qualification

**HARDWARE UPLOAD: BLOCKED. FIRMWARE RESTORATION: NOT VERIFIED.** A board-matched, no-crash-dump application compiled and passed offline image checks. The installed bootloader was identified byte for byte, and ten simulated recovery cases passed. Node 1's exact running slot and a physical return to its original application and settings remain unverified. Physical HMAC-authenticated HTTPS receipt is still **NOT VERIFIED**. New expenditure was PHP 0.

## Verified board and app-only build

| Check | Evidence |
| --- | --- |
| Captured board | ESP32-D0WD-V3 revision 3.1, 4,194,304-byte SPI flash, one table at `0x8000`, and no factory app. The verified Phase 20B pair still matches. |
| Reproduced layout | The build generated a partition table whose **3,072 bytes match the captured table byte for byte**. The reproduction is build input and verification evidence. The captured and installed tables were never modified. |
| Toolchain | Existing ESP-IDF **5.5.5**, Arduino-ESP32 **3.3.12**, Xtensa GCC **14.2.0** toolchain release 20260121. Build ran in a WSL network namespace with only loopback. The Phase 19 dependency lock matches. |
| Application sources | All **11** staged Phase 19 sketch/header files and the vendored libraries match byte for byte. TinyGSM remains **0.12.0** and patched ESP_SSLClient remains **3.1.3**. The original Phase 19 binary still matches its retained evidence. |
| Application image | `luminagrid_phase20c-app-only.bin`, **384,352 bytes**. Installed esptool 5.3.1 `image-info` validated the ESP32 header, checksum, and appended SHA-256. |
| Flash and silicon | **4 MB / DIO / 80 MHz**, declared ESP32 chip revision range **v3.1–v3.99**. The captured v3.1 is in range. Independent hardware validation of the eFuse block revision and startup of this artifact has not been performed. |
| OTA slot fit | Each slot is **1,310,720 bytes**. The binary leaves **926,368 bytes** by size. This calculation does not grant permission to overwrite either slot. |
| Static memory | **54,256 bytes DRAM**, 126,480 bytes remaining in the link report. **50,047 bytes IRAM**, 81,025 bytes remaining. The isolated receipt task requests an **8,192-byte stack**. Actual free heap, TLS peak allocation, and stack high-water mark are **NOT VERIFIED**. |
| App-only output | The isolated WSL build's `app-only/` output contains only the application binary. Local SDK intermediate bootloader and partition files are outside that output. Stock Arduino upload and generated IDF flash instructions can overwrite `ota_0` at `0x10000` and are outside the recovery plan. |

The local build configuration and offline recipe are isolated under Phase 20C. [Build recipe](../../../backend/ingestion-phase20/phase20c/build-offline.sh), [Matched partition CSV](../../../backend/ingestion-phase20/phase20c/sdk/partitions-node1.csv)

| Region | Offset | Size |
| --- | ---: | ---: |
| Partition table sector | `0x8000` | 4 KiB |
| NVS | `0x9000` | 20 KiB |
| OTA selector sectors | `0xE000`, `0xF000` | 4 KiB each |
| `ota_0` | `0x10000` | 1,280 KiB |
| `ota_1` | `0x150000` | 1,280 KiB |
| SPIFFS | `0x290000` | 1,408 KiB |
| Core dump | `0x3F0000` | 64 KiB |

## Application startup and persistent settings audit

| Startup stage | Finding |
| --- | --- |
| ROM and installed second stage | The installed bootloader runs before the app and owns OTA selector writes. App link guards cannot constrain it. The installed policy and failure behavior are assessed below. |
| ESP-IDF before `app_main()` | Reviewed the linked system-init descriptors and C++ constructors. Flash startup attaches and probes the flash driver, validates its size, and sets up locks and OS functions. The reviewed ESP32 security and eFuse init paths start crypto and perform checks. The linked pre-main constructors initialize UART, strings, TLS objects, time/heap/libc, and console support. The linked artifact has no NVS initializer, NVS mutator, Wi-Fi radio startup, filesystem mount, or app OTA selector mutator. Driver and ROM behavior still needs hardware observation. |
| Stock Arduino startup | Arduino-ESP32 3.3.12 `main.cpp:app_main()` calls `initArduino()`. In `esp32-hal-misc.c` it can acknowledge a pending OTA trial and calls `nvs_flash_init()`. A no-free-pages or newer-format error can trigger `esp_partition_erase_range()`. Both paths are excluded from the candidate. |
| Phase 20C startup | `CONFIG_AUTOSTART_ARDUINO` is off. The isolated `app_main()` starts the existing `setup()` / `loop()` in its own task without calling `initArduino()` or acknowledging a trial. Wi-Fi NVS and PHY calibration storage are off. The stock NVS erase recovery marker is absent from the binary. [Isolated startup](../../../backend/ingestion-phase20/phase20c/sdk/main/startup.cpp) |
| Defense in depth | All 20 linker wrap options are present. Guards return `ESP_ERR_NOT_SUPPORTED` for named NVS init/erase/commit, flash write/erase, partition mutation, and OTA selector/rollback calls. The final defined symbols include the read-only `esp_ota_get_running_partition()`, and no linked implementations of the guarded application mutation APIs. The guards apply to application-linked calls. [Flash guards](../../../backend/ingestion-phase20/phase20c/sdk/main/flash_guards.c) |
| Panic handling | Effective SDK config disables flash/UART core dumps, debugger-aware panic, and both GDB stub paths. The linked ELF has no core-dump writer or GDB panic-handler entry point. |
| Sketch and modem | The unchanged `setup()` exits before UART2 or modem activity with its empty operator-approved TLS profile. The preserved authorized path uses SIM800L packet/socket handling, ESP32 CA and hostname validation, RAM-only grant data and cleanup, and the existing one-shot receipt endpoint behavior. It retains physical `node001` / sid `"1"`. Stock Wi-Fi, Bluetooth provisioning, filesystem, storage and OTA update paths are outside the linked receipt flow. |

**VERIFIED offline:** the analyzed application does not link the stock Arduino NVS initialization/erase route, and the checks found no reachable application startup path that erases or migrates NVS. **NOT VERIFIED:** on-target execution, actual settings before and after a lab trial, and behavior of any later build with a real endpoint profile. The later build must be rechecked against the same constraints. No storage contents or values were decoded.

## Exact installed bootloader policy

The 24,992-byte installed bootloader matches the locally installed Arduino-ESP32 3.3.12 **`bootloader_qio_80m.elf`** converted with the Arduino platform recipe and a **DIO/80 MHz/4 MB** encoded header. The DIO, QIO/40 MHz and other installed variants were checked independently. The captured two-sector selector region also matches the bundled Arduino initial selector image.

Disassembly of the matched ELF confirms the rollback branch in `bootloader_utility_get_selected_boot_partition()`. It calls `write_otadata()` to mark an existing `PENDING_VERIFY` record `ABORTED` on a subsequent boot and to mark a selected `NEW` record `PENDING_VERIFY` before its trial boot. The vendor configuration enables `CONFIG_BOOTLOADER_APP_ROLLBACK_ENABLE`. The captured bootloader's normal source path selects the greatest eligible sequence using `bootloader_common_get_active_otadata()`, with sequence-only CRC validated by `bootloader_common_ota_select_crc()`. Its load path can fall back to another valid app image and can initialize OTA selection through `set_actual_ota_seq()` in the initial-selector case, even without a factory app.

**VERIFIED:** exact installed bootloader identity and compiled trial behavior. Both captured selector records passed CRC. **INFERRED:** `ota_0` is the selected original app for the captured state. It holds the only valid captured application, and the normal boot observation is consistent with it. **NOT VERIFIED:** the actual running slot after the later owner reset, a device-specific successful trial and rollback, or a hardware recovery from interrupted selector programming. A hanging trial may never reset itself. A valid sequence CRC also does not verify the state field.

## Reversible recovery procedure for future qualification

This is an offline procedure assessment. The allowed hardware change set and decisions below are unapproved.

1. **Prove original identity and fresh custody.** Establish the actual running slot with independently retained runtime evidence or an approved read-only method. Preserve the verified historical images and take an approved current baseline for mutable regions before a later write. Protect the bootloader, partition table, full `ota_0`, NVS, SPIFFS, core-dump range and the other captured bytes. Never infer an empty or disposable slot from the lack of a valid app header. `ota_1` contains historical programmed bytes, and both original selector sectors must be recoverable.
2. **Stage and verify before changing selection.** Model only the sector-aligned app range inside the confirmed alternate slot. Read back and validate the staged image before setting a trial selector. Preserve the original winning selector and keep the original app untouched. A torn or failed alternate app write must leave the original selection in place. The reviewed software must reject wider change sets. No generic multi-image upload or all-flash erase belongs in this procedure.
3. **Select a reversible one-boot trial.** A future verified procedure would create a CRC-valid `NEW` selector in the secondary sector, retaining the original winning sector. The installed bootloader changes the trial to `PENDING_VERIFY`. The lab app leaves that state unconfirmed. Successful receipt alone authorizes no selector mutation. A later reset can abort the trial and return to the original app when the selector and original image are still valid. No automatic rollback claim covers a hung CPU or torn state.
4. **Recover in ROM if selection or boot fails.** Hold the approved ROM session through the entire recovery. Verify the original app and protected data. Using the immutable current baseline, restore and verify the original primary selector first, then the other selector. Confirm both original selectors and the original selection before restoring and verifying all affected alternate-slot bytes. Keep the existing alternate image intact until its selector can no longer boot it. If any restore or readback fails, hold for review. No unconditional retry or boot with partial evidence.
5. **Recheck settings and runtime startup.** Reject scoped recovery if the current NVS or any excluded bytes differ from their baseline. Investigate the change and apply only a separately approved, exact settings-recovery plan. Review both selectors, the alternate slot and the untouched original app before the owner boots. Verify the running original app and settings rather than inferring restoration from the boot banner or the application prompt alone.

## Offline failure evidence

The model opened the two private captures read-only, rechecked their lengths and matching hash, parsed the captured layout, and made disposable full-image copies in RAM. It loaded the actual Phase 20C application as the trial candidate. No changed private image was written to disk. [Memory-only recovery model](../../../backend/ingestion-phase20/phase20c/recovery_model.py)

| Scenario | Result |
| --- | --- |
| Captured baseline | `ota_0` selected with no modeled selector write. |
| Interrupted alternate upload | Original still boots. Exact restoration of the simulated image passes. |
| Torn trial selector | Original still boots. Selector repair and exact restoration pass. |
| Valid trial and failed boot | Trial becomes pending. Next modeled reset aborts it and selects the original app. |
| Invalid trial app despite selector | Image validation falls back to the original. |
| Both selectors erased, no factory | Fallback selects the original and may initialize a selector. Restore both original selectors to recover exact bytes. |
| Both sequence CRCs corrupted | Image fallback succeeds without assuming selector auto-repair. |
| State corruption with valid sequence CRC | The modeled trial can continue booting without pending-state rollback. Independent ROM recovery is necessary. |
| Interrupted selector restoration | The original image is still available. A complete verified replay of the modeled restore matches the original snapshot. |
| Unexpected NVS change | Scoped recovery refuses the change. No automatic settings rollback. |

**10 model cases passed, 0 failed.** Every successful recovery case compared the complete repaired RAM snapshot to the original. The existing Phase 19 timing suite passed **11/11**. Private capture contents, private digests, and paths are excluded from this report.

## Recovery feasibility decision

Offline simulation supports an alternate-slot strategy with the exact original selectors and alternate-slot bytes retained. **A physical Node 1 restoration demonstration cannot be authorized on the present evidence.** The original running slot remains inferred, the deliberate trial-selector and recovery write path has not been demonstrated on matching hardware, and after-boot settings and restoration are unverified. The current candidate contains an empty real endpoint profile. No physical receipt or TLS grant is ready to run against Node 1.

The safest next milestone is to independently establish the original running slot and qualify the alternate-slot and selector recovery on an already-owned matching spare, if one is available and separately authorized, with a synthetic layout and no copy of Node 1's private data. Continue offline rehearsal if a suitable spare or independently verified rollback path is unavailable. Only after that evidence and a verified settings-retention plan should the owner review a physical Node 1 recovery demonstration and then the existing single, certificate-verified HMAC receipt procedure.

Production firmware, original Phase 18/19 files and artifacts, historical Capture A and both verified backups were preserved. There was no COM8 access, reset, flash write/erase, eFuse modification, Tailscale Funnel activation, or Firebase contact.
