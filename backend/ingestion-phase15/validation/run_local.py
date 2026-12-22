"""Run Phase 15 local TLS integration and protected service regression tests."""
import json
import os
from pathlib import Path
from queue import Queue
import re
import socket
import ssl
import subprocess
from threading import Thread

here = Path(__file__).resolve().parent
wsl = ["wsl.exe", "--distribution", "Ubuntu", "--exec"]
node_archive = Path(os.environ["LOCALAPPDATA"]) / "Temp/LuminaGrid-Phase11-Node-24.22.3/node-v24.22.3-linux-x64.tar.xz"
script = here / "run_wsl.sh"

def wsl_path(path):
    return subprocess.check_output(wsl + ["wslpath", "-a", str(path)], text=True).strip()

command = wsl + ["bash", wsl_path(script), wsl_path(node_archive)]

def expect(condition, reason):
    if not condition:
        raise RuntimeError(reason)

def windows_context(ready):
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    context.minimum_version = context.maximum_version = ssl.TLSVersion.TLSv1_2
    context.load_verify_locations(cadata=ready["ca"])
    expect(context.check_hostname and context.verify_mode == ssl.CERT_REQUIRED, "TLS verification disabled")
    return context

def windows_tls_check(ready):
    context = windows_context(ready)
    for port in [ready["originPort"], ready["relayPort"]]:
        with socket.create_connection(("127.0.0.1", port), timeout=4) as tcp:
            with context.wrap_socket(tcp, server_hostname=ready["hostname"]) as tls:
                expect(tls.version() == "TLSv1.2", "unexpected TLS version")
                expect(("DNS", ready["hostname"]) in tls.getpeercert()["subjectAltName"], "missing SAN")
    return "PASS"

def windows_endpoint_state(ready, key):
    context = windows_context(ready)
    try:
        tcp = socket.create_connection(("127.0.0.1", ready[key]), timeout=2)
    except ConnectionRefusedError:
        return "tcp_refused"
    except TimeoutError:
        return "tcp_timeout"
    with tcp:
        try:
            with context.wrap_socket(tcp, server_hostname=ready["hostname"]):
                return "tls_still_reachable"
        except ssl.SSLCertVerificationError:
            return "unexpected_tls_peer"
        except (ConnectionResetError, ConnectionAbortedError, ssl.SSLEOFError):
            return "forwarder_accepted_tcp_then_closed"
        except TimeoutError:
            return "forwarder_accepted_tcp_tls_timeout"


with subprocess.Popen(command + ["relay"], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                      stderr=subprocess.PIPE, text=True) as process:
    channel = Queue()
    Thread(target=lambda: channel.put(process.stdout.readline()), daemon=True).start()
    ready = {}
    local = "FAIL"
    error = None
    try:
        ready = json.loads(channel.get(timeout=60))
        expect(ready.get("ready") is True, "relay failed before TLS check")
        local = windows_tls_check(ready)
    except Exception as failure:
        error = type(failure).__name__
    finally:
        remainder, warnings = process.communicate(input="finish\n" if process.poll() is None else None, timeout=35)
    relay = [json.loads(line) for line in remainder.splitlines() if line.startswith("{")]
    relay_summary = relay[-1] if relay else {}
    relay_status = process.returncode

windows_after_stop = {}
if local == "PASS" and relay_status == 0:
    windows_after_stop = {
        role: windows_endpoint_state(ready, role + "Port") for role in ("relay", "origin")
    }
windows_shutdown = bool(windows_after_stop) and not any(
    state in {"tls_still_reachable", "unexpected_tls_peer"} for state in windows_after_stop.values()
)

regression = subprocess.run(command + ["regression"], capture_output=True, text=True, timeout=120)
log = regression.stdout + regression.stderr
(here / "protected-suite.tap.txt").write_text(log, encoding="utf-8")
counts = {key: int(value) for key, value in re.findall(r"^# (tests|pass|fail|skipped) (\d+)$", log, re.M)}
out = {
    "windows_to_wsl_verified_tls12": local,
    "windows_check_error_type": error,
    "windows_post_shutdown_tls_unreachable": windows_shutdown,
    "windows_post_shutdown_socket_observations": windows_after_stop,
    "windows_tcp_refusal_for_both_confirmed": bool(windows_after_stop) and
        all(state == "tcp_refused" for state in windows_after_stop.values()),
    "local_wsl_integration": relay_summary if relay_summary else {
        "failure": ready.get("failure", "worker_exit_without_summary"), "source_line": ready.get("line"),
    },
    "relay_exit_code": relay_status,
    "protected_suite": counts,
    "nonroot_ext4_read_only": '"check":"non-root read-only snapshot","result":"PASS"' in log,
    "protected_suite_exit_code": regression.returncode,
    "actual_funnel_chain_and_physical_node1": "NOT VERIFIED",
    "actual_independent_storage_and_approval_custody": "NOT VERIFIED",
}
(here / "local-results.json").write_text(json.dumps(out, indent=2) + "\n", encoding="utf-8")
print(json.dumps(out, indent=2))
if regression.returncode:
    print("\n".join(log.splitlines()[-35:]))
if warnings:
    print(warnings)
successful = (local == "PASS" and windows_shutdown and relay_status == 0 and regression.returncode == 0
              and counts == {"tests": 17, "pass": 17, "fail": 0, "skipped": 0})
raise SystemExit(0 if successful else 1)
