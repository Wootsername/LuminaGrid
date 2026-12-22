"""Read only the source metadata and matching filenames. Never print source or private data."""
from pathlib import Path
import hashlib
import json
import os
import re

here = Path(__file__).resolve().parent
repo = here.parents[2]
arduino = Path(r"C:\Users\ASUS\OneDrive\Documents\Arduino")
original_dir = arduino / "LuminaGrid_Firebase_Test"
original = original_dir / "LuminaGrid_Firebase_Test.ino"
content = original.read_text(encoding="utf-8-sig")
expected = json.loads((repo/"backend/ingestion-phase18/validation/preservation-baseline.json").read_text())
digest = hashlib.sha256(original.read_bytes()).hexdigest()
assert expected["files"][str(original)] == digest
temp = Path(os.environ["LOCALAPPDATA"])/"Temp"
locations = [original_dir, *arduino.glob("*LuminaGrid*"), *temp.glob("*LuminaGrid*"),
             temp/"arduino/sketches"]
fn = re.compile(r"^LuminaGrid_Firebase_Test(?:\.ino)?\.(?:bin|elf|hex|merged\.bin|map)$", re.I)
candidates = {file.resolve() for folder in locations if folder.is_dir()
              for file in folder.rglob("LuminaGrid_Firebase_Test*") if file.is_file() and fn.match(file.name)}
summary = {
    "source_sha256_matches_phase18_baseline": True,
    "source_sha256": digest,
    "historical_node003_in_source": "node003" in content,
    "main_project_file_count": sum(file.is_file() for file in original_dir.iterdir()),
    "known_good_named_binary_candidates": len(candidates),
    "partition_file_in_original_project": (original_dir/"partitions.csv").exists(),
    "include_names": re.findall(r"^#include\s+[<\"]([^>\"]+)[>\"]", content, re.M),
    "direct_storage_reference_found": bool(re.search(r"\b(?:Preferences|EEPROM|SPIFFS|LittleFS|nvs_flash_\w+)\b",content)),
    "actual_flash_and_restore": "NOT VERIFIED",
    "hardware_upload": "BLOCKED",
}
(here/"restore-inventory.json").write_text(json.dumps(summary,indent=2)+"\n")
print(json.dumps(summary,indent=2))
