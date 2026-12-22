"""Send a synthetic signed HTTPS request from Windows to the actual lab origin in WSL."""
from datetime import datetime, timezone
import hashlib
import hmac
import json
import os
from pathlib import Path
from queue import Queue
import secrets
import socket
import ssl
import subprocess
from threading import Thread

here = Path(__file__).resolve().parent
wsl = ["wsl.exe", "--distribution", "Ubuntu", "--exec"]
archive = Path(os.environ["LOCALAPPDATA"]) / "Temp/LuminaGrid-Phase11-Node-24.22.3/node-v24.22.3-linux-x64.tar.xz"

def linux_path(path):
    return subprocess.check_output(wsl + ["wslpath", "-a", str(path)], text=True).strip()

command = wsl + ["bash", linux_path(here / "run_wsl.sh"), linux_path(archive)]

def verified_request(ready, key, op_id):
    identity, host = ready["identity"], ready["hostname"]
    audience = "luminagrid-phase7-staging-v1"
    timestamp = datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
    body = ('{"current":1.800,"voltage":12.00,"ambient_light":1,"power_consumption":21.60,'
            '"light_status":"ON","timestamp":"' + timestamp + '","reading_id":"r_18_abcd","streetlight_id":1}').encode()
    nonce = secrets.token_hex(16)
    fields = ["LUMINAGRID-HMAC-SHA256-V1", audience, "POST", "/v1/device/telemetry",
              identity["deviceId"], identity["keyId"], identity["version"], timestamp, nonce,
              op_id.hex(), hashlib.sha256(body).hexdigest(), ""]
    mac = hmac.new(key, "\n".join(fields).encode(), hashlib.sha256).hexdigest()
    lines = ["POST /v1/device/telemetry HTTP/1.1", "Host: " + host, "Content-Type: application/json",
             "Content-Length: " + str(len(body)), "Connection: close",
             "X-LG-Device-Id: " + identity["deviceId"], "X-LG-Key-Id: " + identity["keyId"],
             "X-LG-Key-Version: " + identity["version"], "X-LG-Timestamp: " + timestamp, "X-LG-Nonce: " + nonce,
             "X-LG-Request-Id: " + op_id.hex(), "X-LG-Signature: " + mac, "", ""]
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    context.minimum_version = context.maximum_version = ssl.TLSVersion.TLSv1_2
    context.load_verify_locations(cadata=ready["pem"])
    with socket.create_connection(("127.0.0.1", ready["port"]), timeout=5) as tcp:
        with context.wrap_socket(tcp, server_hostname=host) as client:
            assert client.version() == "TLSv1.2"
            assert ("DNS", host) in client.getpeercert()["subjectAltName"]
            client.sendall("\r\n".join(lines).encode() + body)
            with client.makefile("rb") as wire:
                status = wire.readline(180).split()[1]
                headers = {}
                for _ in range(16):
                    line = wire.readline(300)
                    if line == b"\r\n":
                        break
                    name, value = line.split(b":", 1)
                    headers[name.lower()] = value.strip()
                reply = json.loads(wire.read(int(headers[b"content-length"])))
                assert status == b"404"
                assert reply == {"code": "receipt_not_found", "request_id": op_id.hex()}

summary = {"exit_code": 1, "windows_verified_tls12_authenticated_404": False}
with subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE) as proc:
    channel = Queue()
    Thread(target=lambda: [channel.put(line) for line in proc.stdout], daemon=True).start()
    key = bytearray(secrets.token_bytes(32))
    op_id = secrets.token_bytes(16)
    try:
        ready = json.loads(channel.get(timeout=45))
        assert ready["ready"]
        identity = ready["identity"]
        scope = "\n".join(["phase18-ram", ready["hostname"], ready["rootSha256"],
            "luminagrid-phase7-staging-v1", identity["deviceId"], identity["keyId"],
            identity["version"], "node001", "1", ""])
        frame = bytearray(b"LG18") + op_id + key + hashlib.sha256(scope.encode()).digest()
        try:
            proc.stdin.write(frame)
            proc.stdin.flush()
            proc.stdin.close()
        finally:
            frame[:] = bytes(len(frame))
        assert json.loads(channel.get(timeout=12)) == {"armed": True}
        verified_request(ready, key, op_id)
        summary["windows_verified_tls12_authenticated_404"] = True
        outcome = json.loads(channel.get(timeout=15))
        assert outcome == {"accepted": 1, "originAndRelayClosed": True, "cliGracefulStop": True}
        assert proc.wait(timeout=6) == 0
        summary.update({"exit_code": 0, "safe_authentication_events": 1, "wsl_listener_closure": True,
                        "wsl_cli_sigterm_before_arm": True})
    except Exception as error:
        summary["failure_type"] = type(error).__name__
    finally:
        key[:] = bytes(len(key))
        if proc.poll() is None:
            proc.kill()
            proc.wait(timeout=5)
summary["scope"] = "Windows localhost to disposable WSL origin, no public Funnel, modem or hardware"
(here / "wsl-results.json").write_text(json.dumps(summary, indent=2) + "\n", encoding="utf-8")
print(json.dumps(summary, indent=2))
raise SystemExit(summary["exit_code"])
