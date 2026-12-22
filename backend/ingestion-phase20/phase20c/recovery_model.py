"""Phase 20C memory-only recovery validation against the approved capture pair."""

import binascii
from contextlib import ExitStack
from dataclasses import dataclass
import hashlib
import io
import os
from pathlib import Path
import struct
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "validation"))
from backup_evidence import open_private_regular, partition_summary, stable

FLASH = 0x400000
SECTOR = 0x1000
TABLE = 0x8000
NVS = 0x9000
OTA_INFO = 0xE000
SLOTS = (0x10000, 0x150000)
SLOT_BYTES = 0x140000
END_OTA1 = 0x290000
ERASED = 0xFFFFFFFF
NEW, PENDING, VALID, INVALID, ABORTED = range(5)
SELECTOR = struct.Struct("<I20sII")


class ModelError(Exception):
    pass


def require(condition, message):
    if not condition:
        raise ModelError(message)


def esp_image_valid(flash, at, limit):
    header = flash[at:at + 24]
    if len(header) != 24 or header[0] != 0xE9 or not 1 <= header[1] <= 16 or header[23] != 1:
        return False
    if struct.unpack_from("<H", header, 12)[0] != 0:
        return False
    cursor = at + 24
    checksum = 0xEF
    for _ in range(header[1]):
        if cursor + 8 > limit:
            return False
        _, size = struct.unpack_from("<II", flash, cursor)
        cursor += 8
        if cursor + size > limit or size % 4:
            return False
        for value in memoryview(flash)[cursor:cursor + size]:
            checksum ^= value
        cursor += size
    digest_at = at + ((cursor - at + 16) // 16) * 16
    return (
        digest_at + 32 <= limit
        and flash[digest_at - 1] == checksum
        and hashlib.sha256(memoryview(flash)[at:digest_at]).digest() == flash[digest_at:digest_at + 32]
    )


@dataclass(frozen=True)
class Record:
    seq: int
    label: bytes
    state: int
    crc: int

    @property
    def crc_valid(self):
        return self.crc == binascii.crc32(struct.pack("<I", self.seq), ERASED)

    @property
    def invalid(self):
        return self.seq == ERASED or self.state in (INVALID, ABORTED)

    @property
    def slot(self):
        return ((self.seq - 1) & ERASED) % len(SLOTS)

    @property
    def encoded(self):
        return SELECTOR.pack(self.seq, self.label, self.state, self.crc)


def read_selectors(flash):
    return [Record(*SELECTOR.unpack_from(flash, OTA_INFO + sector * SECTOR)) for sector in range(2)]


def encode_record(sequence, state):
    seq = struct.pack("<I", sequence)
    return Record(sequence, b"\xff" * 20, state, binascii.crc32(seq, ERASED))


def write_selector(flash, index, record, written=SELECTOR.size):
    at = OTA_INFO + index * SECTOR
    flash[at:at + SECTOR] = b"\xff" * SECTOR
    flash[at:at + written] = record.encoded[:written]


def next_boot(flash):
    # Selection, transitions and no-factory fallback in the byte-matched
    # ESP-IDF 5.5.5 Arduino bootloader. This models successful sector writes.
    selectors = read_selectors(flash)
    for index, record in enumerate(selectors):
        if record.state == PENDING:
            write_selector(flash, index, Record(record.seq, record.label, ABORTED, record.crc))
    selectors = read_selectors(flash)
    initial = False
    if all(record.invalid for record in selectors):
        preferred = 0
        initial = all(record.seq == ERASED or not record.crc_valid for record in selectors)
    else:
        eligible = [(i, r) for i, r in enumerate(selectors) if not r.invalid and r.crc_valid]
        preferred = 0
        if eligible:
            active, winner = max(eligible, key=lambda pair: pair[1].seq)
            preferred = winner.slot
            if winner.state == NEW:
                write_selector(flash, active, Record(winner.seq, winner.label, PENDING, winner.crc))
    order = (preferred, 1 - preferred)
    for slot in order:
        if esp_image_valid(flash, SLOTS[slot], SLOTS[slot] + SLOT_BYTES):
            if initial:
                write_selector(flash, 0, encode_record(slot + 1, VALID))
            return slot
    return None


def stage_trial(flash, candidate, written=None):
    size = (len(candidate) + SECTOR - 1) // SECTOR * SECTOR
    offset = SLOTS[1]
    flash[offset:offset + size] = b"\xff" * size
    count = len(candidate) if written is None else written
    flash[offset:offset + count] = candidate[:count]


def untouched(flash, original):
    return flash[:OTA_INFO] == original[:OTA_INFO] and flash[SLOTS[0]:SLOTS[1]] == original[SLOTS[0]:SLOTS[1]] and flash[END_OTA1:] == original[END_OTA1:]


def restore_snapshot_in_rom(flash, original):
    # Models a separately authorized recovery, with no boot between writes.
    # Refuse if NVS or any other excluded area has changed.
    require(untouched(flash, original), "protected_region_differs")
    for at, size in ((OTA_INFO, SECTOR), (OTA_INFO + SECTOR, SECTOR), (SLOTS[1], SLOT_BYTES)):
        flash[at:at + size] = original[at:at + size]
        require(flash[at:at + size] == original[at:at + size], "restoration_readback_mismatch")


def exercise(original, candidate):
    require(len(candidate) <= SLOT_BYTES and esp_image_valid(candidate, 0, len(candidate)), "invalid_lab_image")
    initial = bytearray(original)
    selectors = read_selectors(initial)
    require(next_boot(initial) == 0 and initial == original, "captured_baseline_did_not_boot_ota_0")
    require(not esp_image_valid(original, SLOTS[1], END_OTA1), "alternate_slot_has_a_valid_app")
    require(any(value != 0xFF for value in original[SLOTS[1]:END_OTA1]), "alternate_slot_expected_historical_data")
    eligible = [(i, row) for i, row in enumerate(selectors) if row.crc_valid and not row.invalid]
    winner, primary = max(eligible, key=lambda pair: pair[1].seq)
    require(primary.slot == 0, "unexpected_captured_selector")
    alternate = 1 - winner
    sequence = max(row.seq for _, row in eligible) + 1
    if (sequence - 1) % len(SLOTS) != 1:
        sequence += 1
    require(sequence < ERASED, "sequence_headroom_unverified")
    trial = encode_record(sequence, NEW)

    def finish(name, flash):
        restore_snapshot_in_rom(flash, original)
        require(flash == original, "whole_snapshot_restoration_mismatch")
        print("PASS " + name)

    print("PASS captured selectors choose ota_0 without a modeled write")

    flash = bytearray(original)
    stage_trial(flash, candidate, len(candidate) // 2)
    require(next_boot(flash) == 0, "interrupted_upload_should_keep_original_boot")
    finish("interrupted alternate-slot write preserves original boot and full recovery", flash)

    flash = bytearray(original)
    stage_trial(flash, candidate)
    write_selector(flash, alternate, trial, 28)
    require(next_boot(flash) == 0, "torn_selector_should_keep_original_boot")
    finish("torn trial selector falls back to original and is repaired in ROM", flash)

    flash = bytearray(original)
    stage_trial(flash, candidate)
    write_selector(flash, alternate, trial)
    require(next_boot(flash) == 1 and read_selectors(flash)[alternate].state == PENDING, "trial_not_pending")
    require(untouched(flash, original), "trial_mutated_protected_regions")
    require(next_boot(flash) == 0 and read_selectors(flash)[alternate].state == ABORTED, "failed_trial_did_not_rollback")
    finish("new trial becomes pending and the next reset aborts a failed boot", flash)

    flash = bytearray(original)
    stage_trial(flash, candidate, len(candidate) // 2)
    write_selector(flash, alternate, trial)
    require(next_boot(flash) == 0, "invalid_trial_image_did_not_fall_back")
    finish("invalid trial image takes image-validation fallback", flash)

    flash = bytearray(original)
    flash[OTA_INFO:OTA_INFO + 2 * SECTOR] = b"\xff" * (2 * SECTOR)
    require(next_boot(flash) == 0, "no_factory_selector_fallback_failed")
    require(read_selectors(flash)[0].state == VALID, "initial_selector_not_seeded")
    require(untouched(flash, original), "seeded_selection_mutated_protected_regions")
    finish("erased selectors fall back to ota_0 and bootloader initializes selector", flash)

    flash = bytearray(original)
    for index in range(2):
        at = OTA_INFO + index * SECTOR + 28
        flash[at] ^= 1
    broken_selectors = bytes(flash[OTA_INFO:OTA_INFO + 2 * SECTOR])
    require(next_boot(flash) == 0, "crc_corruption_fallback_failed")
    require(flash[OTA_INFO:OTA_INFO + 2 * SECTOR] == broken_selectors, "crc_only_case_unexpected_selector_repair")
    finish("two bad CRCs fall back without assuming the bootloader repairs them", flash)

    flash = bytearray(original)
    stage_trial(flash, candidate)
    write_selector(flash, alternate, Record(sequence, trial.label, ERASED, trial.crc))
    require(read_selectors(flash)[alternate].crc_valid, "state_corruption_must_keep_sequence_crc")
    require(next_boot(flash) == 1 and next_boot(flash) == 1, "undefined_state_not_modeled")
    finish("state corruption can bypass trial rollback despite a valid sequence CRC", flash)

    flash = bytearray(original)
    stage_trial(flash, candidate)
    write_selector(flash, alternate, trial)
    # Simulate interruption during restoration of the alternate selector.
    at = OTA_INFO + alternate * SECTOR
    flash[at:at + SECTOR] = b"\xff" * SECTOR
    flash[at:at + 28] = original[at:at + 28]
    require(next_boot(flash) == 0, "interrupted_recovery_lost_known_good_boot")
    finish("interrupted selector restoration still leaves original app available", flash)

    flash = bytearray(original)
    flash[NVS] ^= 1
    try:
        restore_snapshot_in_rom(flash, original)
    except ModelError as error:
        require(str(error) == "protected_region_differs", "unexpected_restore_refusal")
    else:
        raise ModelError("settings_change_should_prevent_unreviewed_restore")
    print("PASS unexpected NVS change blocks the scoped recovery")


def main():
    require(len(sys.argv) == 2, "supply_only_the_local_lab_image_path")
    private = Path(os.environ["LOCALAPPDATA"], "LuminaGrid", "Phase20", "PrivateBackup")
    with ExitStack() as stack:
        first, first_meta = open_private_regular(private / "node1-pair-01-read-1.bin", FLASH, stack)
        second, second_meta = open_private_regular(private / "node1-pair-01-read-2.bin", FLASH, stack)
        require(not os.path.samestat(first_meta, second_meta), "pair_files_not_distinct")
        original = first.read(FLASH)
        require(len(original) == FLASH and hashlib.sha256(original).digest() == hashlib.file_digest(second, "sha256").digest(),
                "private_pair_integrity_failed")
        layout = partition_summary(io.BytesIO(original), FLASH, TABLE)
        require([(row["offset"], row["bytes"]) for row in layout] == [
            (NVS, 0x5000), (OTA_INFO, 0x2000), (SLOTS[0], SLOT_BYTES), (SLOTS[1], SLOT_BYTES),
            (END_OTA1, 0x160000), (0x3F0000, 0x10000)
        ], "unexpected_snapshot_layout")
        candidate = Path(sys.argv[1]).read_bytes()
        exercise(original, candidate)
        stable(first, first_meta)
        stable(second, second_meta)


if __name__ == "__main__":
    try:
        main()
    except ModelError as error:
        print("FAIL " + str(error))
        sys.exit(2)
    except Exception as error:
        # Filesystem paths and private input bytes do not enter the report.
        print("FAIL " + type(error).__name__)
        sys.exit(2)
