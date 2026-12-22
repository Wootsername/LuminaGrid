# Private flash backup and restoration assessment

**TWO-COPY BACKUP INTEGRITY: VERIFIED. FIRMWARE RESTORATION: NOT VERIFIED. HARDWARE UPLOAD: BLOCKED.**

## Capture A evidence

| Check | Result |
| --- | --- |
| Capture A | **COMPLETED.** Exactly 4,194,304 bytes, with file permissions checked. |
| Capture A duration | **56.2 minutes** at 115200 baud with esptool 5.3.1 and the ESP32 ROM loader. |
| Normal boot after Capture A | **VERIFIED BY OWNER OBSERVATION.** COM8 at 115200 baud showed `boot:0x13 (SPI_FAST_FLASH_BOOT)`, the existing diagnostic application, and the SIM800L `POWER_CYCLED` prompt. |
| Capture B | **NOT PERFORMED.** The remaining window was shorter than the measured first read. |
| Historical Capture A offline SHA-256 | **COMPUTED LOCALLY.** The file had the exact expected length. Its digest and contents remain private. |
| First session two-copy result | **NOT VERIFIED.** The historical hash is separate from the verified Phase 20B pair. |
| Firmware restoration | **NOT VERIFIED.** |
| Hardware upload | **BLOCKED.** |

Keep the original Capture A in its existing private folder. The subsequent verification evidence is recorded below. [Phase 20 inventory](PHASE20_INVENTORY_REPORT.md)

## Phase 20B verified pair evidence

- **Verified pair:** Two fresh, independent 4,194,304-byte ROM-only captures. Both exited 0 and passed restrictive ACL checks.
- **Read durations:** 56.1 minutes and 56.2 minutes. Both ran within the same uninterrupted ROM session.
- **SHA-256 comparison:** MATCH locally at 9:52:21 PM Manila time. Digests remain private.
- **Normal boot after the pair:** VERIFIED BY OWNER OBSERVATION. Serial Monitor at 115200 baud showed `SPI_FAST_FLASH_BOOT` and the diagnostic `POWER_CYCLED` prompt.
- **Firmware restoration:** NOT VERIFIED. **Hardware upload:** BLOCKED.

The original Capture A and verified pair remain in private storage. The next offline assessment is recorded in the [restoration feasibility report](RECOVERY_FEASIBILITY_REPORT.md).

## Verification across ROM sessions

The owner booted the diagnostic application after Capture A. Startup or normal operation may change writable regions such as NVS, PHY data, OTA metadata, a filesystem, or crash data if present. The physical layout and whether anything changed remain unverified.

For the verified backup, use **two fresh, independent full captures in one uninterrupted ROM session**, with no application boot or reset between them. Require exact lengths and matching SHA-256 digests. A mismatch within that pair leaves integrity unverified and stops the session. Preserve the pair privately for review.

A comparison with the historical Capture A is optional and requires a separate offline review. If approved, compare whole-image digests locally. If they differ and the physical partition layout is verified, compare sector or partition summaries privately and report only which region types matched or differed. A cross-session mismatch could reflect writable-state changes. Differences in the bootloader, partition table, or application image regions require review before considering restoration. Whole-image equality across sessions establishes equality of those files but does not establish same-session capture provenance.

## Approve the board, storage, and maintenance window

1. Approve a new maintenance window with an exact date, start and hard stop in Asia/Manila. Scope it to temporary manual ROM entry on physical Node 1 (COM8), two independent full flash reads, private local verification, and manual return to normal boot. The flash range is `0x000000` through `0x3FFFFF` inclusive. Confirm BOOT/EN completion and Serial Monitor closure separately before opening COM8.
2. Use the approved dedicated local NTFS directory `%LOCALAPPDATA%\LuminaGrid\Phase20\PrivateBackup` outside Git, OneDrive, Windows-registered sync roots, and shared folders. Check the resolved path and its ancestors for redirection or reparse points. Verify effective permissions restrict access to the approved custodian and trusted system administrators. Use existing device encryption if available. Provide space for two 4 MiB images plus working headroom. Raw images can contain credentials and settings. Keep both images, any partial images, and unredacted tool output local and outside chat, Git, and cloud storage.
3. Budget **at least 2 hours 30 minutes** for the same 115200-baud ROM-only procedure. Two reads at Capture A's pace take **112.4 minutes**. A 25% allowance adds **28.1 minutes**, leaving about **9.5 minutes** in a 150-minute window for checks, process shutdown, and boot observation. This is a planning estimate based on one measurement. Keep the laptop awake and USB power stable throughout the window. [esptool 5.3.1 ESP32 ROM read implementation](https://github.com/espressif/esptool/blob/v5.3.1/esptool/targets/esp32.py#L358-L383)
4. Before the first read, confirm the remaining time fits the planned pair and shutdown allowance. Before the second, use the first read's actual duration plus the same margin, with time for shutdown. Supervise the reader with a hard process deadline. Stop on any read error, unexpected board or security state, length mismatch, insufficient remaining time, or the deadline. Leave any incomplete output private and unverified. Any new attempt requires separate authorization.

## Check security before reading flash

1. After approval, close Arduino Serial Monitor and other COM8 users. Hold **BOOT**, tap **EN/RESET** while holding BOOT, then release BOOT. Keep Node 1 in this ROM session through both captures. [Espressif manual ROM entry](https://docs.espressif.com/projects/esptool/en/latest/esp32/advanced-topics/boot-mode-selection.html#manual-bootloader)
2. Review the existing [filtered eFuse result](PHASE20_INVENTORY_REPORT.md) as evidence for the confirmed board. It showed flash encryption and Secure Boot disabled, no UART restrictions in the checked fields, and no programmed minimum secure version. Confirm the same board and that there has been no security configuration change. If the identity or security state is uncertain, stop before readout. Any repeat [filtered eFuse summary](READ_ONLY_NODE1_INSPECTION.md#proposed-command-sequence) requires separate authorization. [Classic ESP32 flash encryption status](https://docs.espressif.com/projects/esp-idf/en/stable/esp32/security/flash-encryption.html#esp32-flash-encryption-status)

## Capture two independent full reads

The Phase 20B pair used the two filenames below. They are retained as evidence. These names are occupied and the preflight check rejects reuse. Any later approved capture session needs fresh filenames. The historical Capture A is outside the pair.

- `node1-pair-01-read-1.bin`
- `node1-pair-01-read-2.bin`

The following block prepares the exact esptool 5.3.1 arguments for the supervisor. It does not launch either command. Set `$approvedPrivateDir` to the reviewed local directory at execution time. [esptool 5.3.1 read-flash options](https://github.com/espressif/esptool/blob/v5.3.1/esptool/__init__.py#L972-L994)

~~~powershell
$esp = Join-Path $env:LOCALAPPDATA 'Arduino15\packages\esp32\tools\esptool_py\5.3.1\esptool.exe'
$capture1 = Join-Path $approvedPrivateDir 'node1-pair-01-read-1.bin'
$capture2 = Join-Path $approvedPrivateDir 'node1-pair-01-read-2.bin'
$flashBytes = 4194304
if ((Test-Path -LiteralPath $capture1) -or (Test-Path -LiteralPath $capture2)) {
  throw 'A reserved filename already exists. Stop before opening COM8.'
}
$readArguments = @(
  '--chip', 'esp32', '--port', 'COM8', '--baud', '115200',
  '--before', 'no-reset', '--after', 'no-reset', '--no-stub',
  '--connect-attempts', '1', 'read-flash', '--flash-size', '4MB',
  '0x000000', '0x400000'
)
$read1Arguments = $readArguments + $capture1
$read2Arguments = $readArguments + $capture2
~~~

1. Record the approved Manila start and hard stop as absolute timestamps. Recheck the clock, approved board, tool, directory ACL, storage, and both filenames. For the 150-minute proposal, each baseline read budget is 70.25 minutes, including the 25% margin. Reserve 5 minutes for verification and return to service, which leaves 4.5 minutes for setup before the first reader starts. Stop if the remaining time does not fit this plan.
2. After the owner confirms manual ROM entry and Serial Monitor closure, launch one supervised `esptool.exe` process with `$read1Arguments`. Keep both tool output streams private and report sanitized progress and errors only. Supervise the process against the absolute deadline and monotonic elapsed time. On expiry, end the reader process tree and verify that it exited. Report whether the port was released. Keep any incomplete file private.
3. Confirm the reader exited successfully and left one new regular, non-reparse file of exactly 4,194,304 bytes with the approved inherited ACL. Confirm the board is still in the same ROM session. Calculate the second read budget as the greater of 70.25 minutes or 125% of the first measured duration. Proceed only if that budget plus the shutdown reserve fits before the hard stop.
4. Launch one supervised process with `$read2Arguments`. Apply the same exit, length, and ACL checks. Stop on any error, insufficient time, unexpected device or security state, or the deadline. Keep the results private and make no automatic retry.

## Return to normal boot and verify the local files

1. After the reads finish or stop and the serial tools have closed, open Arduino Serial Monitor at 115200 baud. With **BOOT released**, tap **EN/RESET** once. Confirm `SPI_FAST_FLASH_BOOT` and the existing SIM800L `POWER_CYCLED` prompt. Record the observation without advancing the diagnostic.
2. If both new captures completed, use the [offline verifier](../../../backend/ingestion-phase20/validation/backup_evidence.py) from the repository root in a private local PowerShell session. It checks distinct regular files, an exact 4,194,304-byte length per capture, and equal SHA-256 digests. The owner establishes that both files came from independent hardware reads. Keep the hash and paths in the private record. Share only the result, byte count, tool version, and redacted startup evidence. A matching pair establishes capture integrity. Restoration needs separate verification.

~~~powershell
$privateSummary = & python -B backend/ingestion-phase20/validation/backup_evidence.py $capture1 $capture2 --size 4194304 2>&1
$verifyExit = $LASTEXITCODE
if ($verifyExit -ne 0) {
  throw 'The fresh-pair integrity check failed. Keep both images private and stop.'
}
try {
  $pairEvidence = ($privateSummary -join [Environment]::NewLine) | ConvertFrom-Json -ErrorAction Stop
  if ($pairEvidence.integrity -ne 'MATCH' -or $pairEvidence.bytes_per_file -ne 4194304) {
    throw 'The result did not establish matching full images.'
  }
  'Fresh-pair integrity: MATCH (4,194,304 bytes per capture).'
} catch {
  throw 'Fresh-pair integrity could not be verified from the local result.'
} finally {
  $privateSummary = $null
  $pairEvidence = $null
}
~~~

## Map the recovery set before any future upload

[Completed Phase 20B offline assessment](RECOVERY_FEASIBILITY_REPORT.md)

Start this review only when both fresh captures have passed the same-session integrity check. Use read-only handles on the original pair. Keep any derived image slices in the approved private storage. Verify the earliest applicable facts in this order.

1. Establish the partition table offset from matching build or bootloader evidence. Treat any offset inferred only from a plausible table as a candidate. Use the existing `backup_evidence.py` with `--table-offset` for an established offset. Review the MD5, entry types, alignment, bounds, and overlap checks. Stop layout interpretation at an invalid or unsupported table and report the unresolved state.
2. Record the bootloader and bounded app image candidates. In a private local session, use esptool 5.3.1 `--chip esp32 image-info` on each approved private bootloader or app slice. Check chip, header, segment boundaries, checksum, and appended image digest if present. Compare to an approved matching build if available. Record only status, partition type and size as needed. Keep binary slices, hashes, embedded strings, and private paths out of shared output.
3. If OTA metadata exists, review both sectors with the matching bootloader's CRC, sequence, state, and rollback rules. Record possible boot selections. The recorded owner boot banner and operator prompt do not identify the actual app slot. Keep **ACTIVE SLOT: NOT VERIFIED** unless independent evidence establishes the running slot.
4. Inventory settings regions by type and size, including NVS, key storage, PHY data, filesystem, OTA data and crash data when present. Identify which must be retained for the same device and which depend on a particular application build. Review format and preservation requirements without decoding or disclosing stored values. A complete region map and matching captures still leave firmware restoration unverified.

| Component | Required evidence |
| --- | --- |
| Bootloader and table | Recover exact on-device bootloader bytes, build metadata and supported partition table offset. A standard offset is only a candidate until validated against the actual bootloader and layout. On a clear, verified table, the helper may receive `--table-offset` for MD5 and conventional app/data range checks. Unrecognized format or a nonstandard layout requires separate review. [Espressif partition format](https://docs.espressif.com/projects/esp-idf/en/stable/esp32/api-guides/partition-tables.html) |
| Factory and OTA app images | List offsets and lengths from the verified physical table. Privately inspect app slices with Espressif's offline `image-info` for image format, chip header, checksum and embedded validation hash where present. The helper's app magic/chip marker is only a candidate. Do not export image slices, names or strings. Compare against privately retained known-good builds if available. |
| Active app and OTA metadata | Preserve both sectors of the actual OTA data partition when present. Use the same bootloader's OTA semantics to validate its records, sequence and rollback/bootability constraints. Confirm running slot independently where permitted. A bootable header or possible next boot slot is insufficient evidence of the currently running image. [ESP-IDF OTA metadata](https://docs.espressif.com/projects/esp-idf/en/stable/esp32/api-reference/system/ota.html) |
| Data and settings | Preserve the exact ranges for NVS and NVS keys if applicable, PHY/calibration, filesystem and custom settings, OTA data and crash dump areas as present. Record types/sizes and dependency needs. Do not decode or report contents, tokens, passwords or credentials. No production platform data is uploaded or contacted. |

The archived `LuminaGrid_Firebase_Test.ino` helps identify possible dependencies such as Wi-Fi, TLS, Firebase and UART. The source's reused `node003` is not readback evidence of the physical board identity or the compiled firmware. Compare physical build and partition evidence against any owner-produced matching artifact. The Phase 19 app passed an offline ESP32 image checksum and validation hash check with **2 MB, DIO, 40 MHz** in its header. Its compiled layout is single-app. These describe the lab file only and cannot establish the actual Node 1 layout or a restoration image. Both Phase 18/19 sketches and builds remain unchanged.

Restoration needs a separately approved write plan for the verified active/alternate slot, unchanged known boot/security policy, and compatible application, NVS, partition and image metadata. Prefer an already supported reversible application/slot swap. If it cannot preserve the original bootloader, table and data and reliably return to the original app/settings, do not upload. This phase contains no restoration command or write. **Actual restoration can be called verified only after a separately authorized demonstration with booted image/settings checked.**
