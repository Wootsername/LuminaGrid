# Authorized read-only Node 1 inspection

**Further serial access requires separate owner approval.** The owner confirmed COM8 as physical Node 1. The controlled flash-ID retry identified ESP32-D0WD-V3 revision v3.1 with 4 MB SPI flash, and the owner verified normal boot afterward. Flash security and full readout remain unverified. [Phase 20 inventory report](PHASE20_INVENTORY_REPORT.md)

## Approve the exact board and downtime

1. Have the owner physically trace the USB cable from the intended Node 1 to the laptop. Use Windows Device Manager to associate the confirmed USB-to-UART adapter with its COM port under the approved procedure. Use a deliberate single-device comparison only if the owner approves any unplug/replug and its effect on power. Do not choose a COM port by enumeration order or by the sketch's historical `node003` setting. Keep COM details private. Physical Node 1's intended lab binding is `node001` with sid `"1"`.
2. Confirm the board is not providing essential service, schedule a maintenance window, and have the owner approve ROM bootloader entry and return to normal boot. Close Arduino Serial Monitor, other serial tools, background pollers and debuggers. A ROM-loader read is non-writing but execution of the normal application is suspended during bootloader mode. Opening a Windows USB serial adapter can also pulse control lines despite the no-reset flags. Do not open a port if a temporary interruption has not been approved. Tool flags are not a guarantee against board-specific DTR/RTS behavior. [Espressif boot mode selection](https://docs.espressif.com/projects/esptool/en/latest/esp32/advanced-topics/boot-mode-selection.html), [Reset and stub options](https://docs.espressif.com/projects/esptool/en/latest/esp32/esptool/advanced-options.html)
3. Use the pinned executables under `%LOCALAPPDATA%\Arduino15\packages\esp32\tools\esptool_py\5.3.1`. Use an explicit, owner-confirmed COM port. With the board already confirmed in the approved ROM mode, use the reference commands below. All raw tool output is private and can include an identifying MAC even on a flash-ID command. Suppress routine transcripts, never enable tracing, and retain only sanitized outcomes. Do not open extra candidate ports to find the board.

## Proposed command sequence

The completed COM8 flash-ID retry used the separately reviewed invocation recorded in the inventory. The filtered eFuse command was checked in virtual mode only. The PowerShell variables point to the approved local executables and port. Keep captured output in private memory. Inspect it locally without printing raw output into shared logs or chat.

~~~powershell
$flashInfo = & $esp --chip auto --port $port --baud 115200 --before no-reset --after no-reset --no-stub flash-id 2>&1
$flashInfoExit = $LASTEXITCODE
~~~

On success, retain model family/revision, SPI flash manufacturer or JEDEC manufacturer code, detected flash capacity, and status only. Chip family comes from esptool's documented connection-time identification. Avoid `chip-id` on classic ESP32. The original ESP32 does **not** implement ROM `get-security-info`. Command help listing it does not establish support. If it is not the expected classic ESP32, stop and review that chip's documented security and flash commands before continuing. [Classic ESP32 detection protocol](https://docs.espressif.com/projects/esptool/en/latest/esp32/advanced-topics/serial-protocol.html), [Flash ID](https://docs.espressif.com/projects/esptool/en/latest/esp32/esptool/basic-commands.html)

For confirmed classic ESP32, use a **filtered** eFuse summary. Use `UART_DOWNLOAD_DIS` only where applicable to the detected silicon revision (ESP32 V3 and later). Filter out the MAC, security key blocks and unrelated fields entirely. Record no raw bit fields, key data, UART traces, or diagnostic JSON in public output. Absence and unreadability are separate from a known-clear setting.

~~~powershell
$fields = @(
  'FLASH_CRYPT_CNT', 'ABS_DONE_0', 'ABS_DONE_1', 'UART_DOWNLOAD_DIS',
  'DISABLE_DL_ENCRYPT', 'DISABLE_DL_DECRYPT', 'DISABLE_DL_CACHE', 'SECURE_VERSION'
)
# UART_DOWNLOAD_DIS applies to the confirmed ESP32 V3.1.
$fuseInfo = & $fuse --chip esp32 --port $port --baud 115200 --before no-reset --after no-reset summary @fields 2>&1
$fuseInfoExit = $LASTEXITCODE
~~~

The installed 5.3.1 CLI returned all eight selected fields in virtual mode with the default text format. Its JSON option before a multi-field list failed. Inspect the eight results locally and treat missing or unreadable fields as unresolved even if the command exits 0.

- Derive flash encryption from the parity of set bits in readable `FLASH_CRYPT_CNT`. Distinguish Secure Boot V1 (`ABS_DONE_0`) from V2 (`ABS_DONE_1`). Review `SECURE_VERSION` for an anti-rollback constraint and route a nonzero value to recovery review. Record UART restrictions as supported/unknown or applicable restricted/unrestricted, with the download-mode encryption/decryption/cache limitations individually summarized. Do not remove or bypass restrictions. Preserve the existing security state. [Espressif eFuse summary](https://docs.espressif.com/projects/esptool/en/latest/esp32/espefuse/summary-cmd.html), [Classic ESP32 flash encryption](https://docs.espressif.com/projects/esp-idf/en/stable/esp32/security/flash-encryption.html)
- Successful reads do not prove that Secure Boot, encryption, rollback protection or readout restrictions permit a restore. Stop before a general backup on encryption, Secure Boot, uncertain UART/readout settings, unexpected chip/capacity, boot mismatch, or unsafe downtime. Locate an existing owner-approved recovery path before proceeding. If documented ROM access fails, stop with the exact sanitized reason. No RAM stub fallback or destructive commands are part of this procedure.
- If the connection succeeds but readout is unexpectedly limited, do not persist partial output as a verified backup. End the maintenance interval in the owner-approved state. A normal restart to resume service may be a separate action and must not reset stored settings.
