"""Local, metadata-only examination. Does not open ports, create files or write flash."""
import argparse
from contextlib import ExitStack
import hashlib
import json
import os
from pathlib import Path
import stat
import struct

SECTOR = 0x1000
TABLE_BYTES = 0xC00
ROW = struct.Struct("<2sBBLL16sL")
MD5_MARK = b"\xeb\xeb" + b"\xff" * 14
EMPTY_ROW = b"\xff" * ROW.size


class Rejected(Exception):
    """A short, non-sensitive error suitable for the local console."""


def partition_summary(image, image_bytes, offset):
    if offset < SECTOR or offset % SECTOR or offset + SECTOR > image_bytes:
        raise Rejected("table_offset_out_of_bounds")
    image.seek(offset)
    table = image.read(TABLE_BYTES)
    if len(table) != TABLE_BYTES:
        raise Rejected("short_table")
    entries = []
    for i in range(0, len(table), ROW.size):
        block = table[i:i + ROW.size]
        if block[:16] == MD5_MARK:
            if hashlib.md5(table[:i], usedforsecurity=False).digest() != block[16:]:
                raise Rejected("table_md5_mismatch")
            if not entries or table[i + ROW.size:] != b"\xff" * (len(table) - i - ROW.size):
                raise Rejected("unrecognized_table_tail")
            break
        if block == EMPTY_ROW:
            raise Rejected("table_md5_not_present")
        marker, kind, subtype, base, size, _label, flags = ROW.unpack(block)
        if marker != b"\xaa\x50":
            raise Rejected("table_entry_unrecognized")
        if kind not in (0, 1):
            raise Rejected("nonstandard_partition_requires_review")
        alignment = 0x10000 if kind == 0 else SECTOR
        if base < offset + SECTOR or base % alignment or not size or size % SECTOR or base + size > image_bytes:
            raise Rejected("partition_range_unverified")
        entries.append({"type": kind, "subtype": subtype, "offset": base, "bytes": size,
                        "table_encrypted_flag": bool(flags & 1), "table_read_only_flag": bool(flags & 2)})
    else:
        raise Rejected("table_md5_not_present")
    entries.sort(key=lambda entry: entry["offset"])
    for previous, current in zip(entries, entries[1:]):
        if previous["offset"] + previous["bytes"] > current["offset"]:
            raise Rejected("partition_ranges_overlap")
    for entry in entries:
        if entry["type"] != 0:
            continue
        image.seek(entry["offset"])
        header = image.read(24)
        entry["esp_image_header_candidate"] = (
            len(header) == 24 and header[0] == 0xE9 and 1 <= header[1] <= 16
            and struct.unpack_from("<H", header, 12)[0] == 0
        )
    return entries


def open_private_regular(path, expected, context):
    path = Path(path)
    observed = path.lstat()
    if not stat.S_ISREG(observed.st_mode) or getattr(observed, "st_file_attributes", 0) & 0x400:
        raise Rejected("regular_local_file_required")
    handle = context.enter_context(path.open("rb"))
    opened = os.fstat(handle.fileno())
    if not os.path.samestat(observed, opened) or opened.st_size != expected:
        raise Rejected("unexpected_identity_or_flash_length")
    return handle, opened


def stable(handle, earlier):
    current = os.fstat(handle.fileno())
    if (current.st_size, current.st_mtime_ns, current.st_ctime_ns) != (
        earlier.st_size, earlier.st_mtime_ns, earlier.st_ctime_ns
    ):
        raise Rejected("input_changed_during_verification")


def verify_pair(first, second, expected, table_offset=None):
    # This independently compares two files. The operator must establish separate
    # captures and private storage before invoking it.
    if expected < 0x40000 or expected > 0x8000000 or expected & (expected - 1):
        raise Rejected("exact_detected_flash_size_required")
    with ExitStack() as context:
        a, a_stat = open_private_regular(first, expected, context)
        b, b_stat = open_private_regular(second, expected, context)
        if os.path.samestat(a_stat, b_stat):
            raise Rejected("two_distinct_files_required")
        digest = hashlib.file_digest(a, "sha256").hexdigest()
        if digest != hashlib.file_digest(b, "sha256").hexdigest():
            raise Rejected("readbacks_do_not_match")
        data = None if table_offset is None else partition_summary(a, expected, table_offset)
        stable(a, a_stat)
        stable(b, b_stat)
    return {
        "integrity": "MATCH", "bytes_per_file": expected, "sha256": digest,
        "partition_table": "MD5 and conventional app/data bounds checked" if data is not None else "NOT INSPECTED",
        "partition_entries": data,
        "physical_capture_provenance": "OPERATOR EVIDENCE REQUIRED",
        "boot_selection": "NOT VERIFIED",
        "restoration": "NOT VERIFIED",
    }


def cli():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("first", help="First private local readback")
    parser.add_argument("second", help="Second independently captured private local readback")
    parser.add_argument("--size", required=True, type=lambda value: int(value, 0))
    parser.add_argument("--table-offset", type=lambda value: int(value, 0),
                        help="Confirmed offset only, after security review")
    args = parser.parse_args()
    try:
        result = verify_pair(args.first, args.second, args.size, args.table_offset)
    except Rejected as error:
        print(json.dumps({"integrity": "NOT VERIFIED", "reason": str(error)}))
        return 2
    except OSError:
        print(json.dumps({"integrity": "NOT VERIFIED", "reason": "private_input_inaccessible"}))
        return 2
    print(json.dumps(result, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(cli())
