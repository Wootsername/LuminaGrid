"""Only synthetic flash contents. No serial access or real backup files."""
import hashlib
from pathlib import Path
import struct
import tempfile
import unittest

from backup_evidence import MD5_MARK, ROW, Rejected, verify_pair

FLASH_BYTES = 0x40000
TABLE = 0x8000


def row(kind, subtype, address, size, label=b"fixture-private"):
    return ROW.pack(b"\xaa\x50", kind, subtype, address, size, label, 0)


def synthetic(rows=None):
    rows = rows if rows is not None else [
        row(1, 2, 0x9000, 0x4000), row(1, 0, 0xD000, 0x2000),
        row(0, 0x10, 0x10000, 0x10000), row(0, 0x11, 0x20000, 0x10000),
    ]
    data = b"".join(rows)
    data += MD5_MARK + hashlib.md5(data, usedforsecurity=False).digest()
    image = bytearray(b"\xff" * FLASH_BYTES)
    image[TABLE:TABLE + len(data)] = data
    for slot in (0x10000, 0x20000):
        image[slot : slot + 24] = struct.pack("<BBBBI4xH10x", 0xE9, 1, 2, 0, 0, 0)
    return image


class BackupEvidenceTest(unittest.TestCase):
    def setUp(self):
        sandbox = tempfile.TemporaryDirectory(prefix="LuminaGrid-Phase20-synthetic-")
        self.addCleanup(sandbox.cleanup)
        self.first = Path(sandbox.name) / "a.bin"
        self.second = Path(sandbox.name) / "b.bin"

    def pair(self, data, other=None):
        self.first.write_bytes(data)
        self.second.write_bytes(data if other is None else other)
        return self.first, self.second, FLASH_BYTES

    def test_exact_length_and_hash_with_sanitized_table(self):
        blob = synthetic()
        result = verify_pair(*self.pair(blob), table_offset=TABLE)
        self.assertEqual(result["integrity"], "MATCH")
        self.assertEqual(result["sha256"], hashlib.sha256(blob).hexdigest())
        self.assertEqual(result["boot_selection"], "NOT VERIFIED")
        self.assertEqual(result["restoration"], "NOT VERIFIED")
        self.assertEqual(len(result["partition_entries"]), 4)
        self.assertTrue(result["partition_entries"][2]["esp_image_header_candidate"])
        self.assertNotIn("fixture-private", str(result))

    def test_mismatched_readbacks(self):
        changed = synthetic()
        changed[-1] ^= 0x01
        with self.assertRaisesRegex(Rejected, "readbacks_do_not_match"):
            verify_pair(*self.pair(synthetic(), changed))

    def test_truncated_readback(self):
        with self.assertRaisesRegex(Rejected, "flash_length"):
            verify_pair(*self.pair(synthetic(), synthetic()[:-1]))

    def test_duplicate_input_path_is_not_two_readbacks(self):
        self.pair(synthetic())
        with self.assertRaisesRegex(Rejected, "two_distinct_files"):
            verify_pair(self.first, self.first, FLASH_BYTES)

    def test_table_digest_failure(self):
        blob = synthetic()
        blob[TABLE + 18] ^= 0x01
        with self.assertRaisesRegex(Rejected, "table_md5_mismatch"):
            verify_pair(*self.pair(blob), table_offset=TABLE)

    def test_out_of_bounds_partition(self):
        blob = synthetic([row(0, 0, 0x30000, 0x20000)])
        with self.assertRaisesRegex(Rejected, "partition_range_unverified"):
            verify_pair(*self.pair(blob), table_offset=TABLE)

    def test_overlapping_table_rows(self):
        blob = synthetic([row(0, 0, 0x10000, 0x20000), row(0, 0x10, 0x20000, 0x10000)])
        with self.assertRaisesRegex(Rejected, "partition_ranges_overlap"):
            verify_pair(*self.pair(blob), table_offset=TABLE)

    def test_wrong_table_offset_is_not_guessed(self):
        with self.assertRaisesRegex(Rejected, "table_md5_not_present"):
            verify_pair(*self.pair(synthetic()), table_offset=0x7000)

    def test_no_table_analysis_without_a_supplied_offset(self):
        result = verify_pair(*self.pair(synthetic()))
        self.assertEqual(result["partition_table"], "NOT INSPECTED")
        self.assertIsNone(result["partition_entries"])

    def test_limited_image_header_check_detects_wrong_chip(self):
        blob = synthetic()
        blob[0x10000 + 12] = 2
        result = verify_pair(*self.pair(blob), table_offset=TABLE)
        self.assertFalse(result["partition_entries"][2]["esp_image_header_candidate"])
        self.assertEqual(result["restoration"], "NOT VERIFIED")


if __name__ == "__main__":
    unittest.main()
