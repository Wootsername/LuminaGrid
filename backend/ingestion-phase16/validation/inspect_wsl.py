"""Inspect WSL mount and launcher metadata, without opening approval, key or ledger files."""
import grp
import json
import os
from pathlib import Path
import pwd
import shutil
import stat
import subprocess

snapshot = Path("/srv/luminagrid-receipt")
authority = Path("/srv/luminagrid-receipt-authority")
config = Path("/etc/luminagrid-receipt")
runtime = Path("/opt/luminagrid-runtime/bin/node")
service_name = "luminagrid-receipt"

def find_mount(path, *, exact):
    result = subprocess.run(["findmnt", "-n", "-o", "FSTYPE,MAJ:MIN",
                             "-M" if exact else "-T", str(path)],
                            capture_output=True, text=True, check=False, timeout=6)
    if result.returncode != 0 or not result.stdout.strip():
        return None
    filesystem, device = result.stdout.split()
    return {"filesystem": filesystem, "device": device}

try:
    group_id = grp.getgrnam(service_name).gr_gid
except KeyError:
    group_id = None
try:
    service_user_exists = pwd.getpwnam(service_name).pw_uid != 0
except KeyError:
    service_user_exists = False

def metadata(path, *, directory=False, mode=None):
    try:
        details = path.lstat()
    except (FileNotFoundError, PermissionError) as error:
        return {"state": "absent" if isinstance(error, FileNotFoundError) else "not_accessible"}
    correct_type = stat.S_ISDIR(details.st_mode) if directory else stat.S_ISREG(details.st_mode)
    result = {"state": "present", "expected_type": correct_type}
    if mode is not None:
        result.update(
            single_link=details.st_nlink == 1 if not directory else None,
            root_owner=details.st_uid == 0,
            service_group=group_id is not None and details.st_gid == group_id,
            expected_mode=stat.S_IMODE(details.st_mode) == mode,
        )
    return result

snapshot_mount = find_mount(snapshot, exact=True)
authority_mount = find_mount(authority, exact=True)
mounts = subprocess.check_output(["findmnt", "-nr", "-t", "ext4", "-o", "MAJ:MIN"],
                                 text=True, timeout=6).split()
open_listeners = subprocess.check_output(["ss", "-H", "-ltn", "sport = :8443"],
                                          text=True, timeout=6).splitlines()
identity_paths = {
    "snapshot_dir": metadata(snapshot, directory=True, mode=0o750),
    "authority_dir": metadata(authority, directory=True, mode=0o750),
    "profile_dir": metadata(config, directory=True, mode=0o750),
    "key_dir": metadata(config / "keys", directory=True, mode=0o750),
    "tls_dir": metadata(config / "tls", directory=True, mode=0o750),
    "approved_profile": metadata(config / "profile.json", mode=0o440),
    "owner_marker": metadata(config / "OWNER_APPROVED"),
    "approval": metadata(snapshot / "approval.json", mode=0o440),
    "signature": metadata(snapshot / "approval.sig", mode=0o440),
    "signer_public_key": metadata(config / "approval-signer.pem", mode=0o440),
    "current_head": metadata(authority / "current.json", mode=0o440),
    "snapshot": metadata(snapshot / "ledger.sqlite", mode=0o440),
    "tls_chain": metadata(config / "tls/chain.pem", mode=0o440),
    "tls_key": metadata(config / "tls/key.pem", mode=0o440),
    "tls_root": metadata(config / "tls/root.pem", mode=0o440),
    "installed_runtime": metadata(runtime),
}
print(json.dumps({
    "ubuntu_version": next(line.split("=", 1)[1].strip('"') for line in
        Path("/etc/os-release").read_text().splitlines() if line.startswith("VERSION_ID=")),
    "init": Path("/proc/1/comm").read_text().strip(),
    "wsl2_kernel": "wsl2" in os.uname().release.lower(),
    "unprivileged_inspection": os.getuid() != 0,
    "root_mount": find_mount(Path("/"), exact=True),
    "windows_drive_mount": find_mount(Path("/mnt/c"), exact=True),
    "distinct_ext4_devices_currently_mounted": len(set(mounts)),
    "snapshot_exact_mount": snapshot_mount,
    "authority_exact_mount": authority_mount,
    "snapshot_and_authority_devices_distinct": (
        snapshot_mount["device"] != authority_mount["device"]
        if snapshot_mount and authority_mount else None
    ),
    "launcher_service_user_present": service_user_exists,
    "launcher_service_group_present": group_id is not None,
    "phase12_metadata": identity_paths,
    "port_8443_listener_count": len(open_listeners),
    "tailscale_cli_present": shutil.which("tailscale") is not None,
    "independent_rollback_custody": "NOT VERIFIED",
    "snapshot_signature_generation_and_key_validation": "NOT VERIFIED",
}, indent=2))
