"""Generate disposable certificate chains, then test the native BearSSL client."""
from pathlib import Path
import json
import hashlib
import os
import re
import subprocess
import tempfile

here = Path(__file__).resolve().parent
root = here.parents[2]
node = Path(os.environ["LOCALAPPDATA"]) / "Temp/LuminaGrid-Phase11-Node-24.22.3/node.exe"
openssl = Path(r"C:\Program Files\Git\usr\bin\openssl.exe")
temp = tempfile.TemporaryDirectory(prefix="LuminaGrid-Phase18-TLS-")
certs = Path(temp.name)
host = "receipt.phase18.test"
def ssl(*args):
    subprocess.run([str(openssl), *args], cwd=certs, capture_output=True, text=True, check=True)

for name in ["ca", "wrong"]:
    ssl("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-sha256", "-days", "2",
        "-keyout", name+".key", "-out", name+".pem", "-subj", "/CN=Phase14 "+name,
        "-addext", "basicConstraints=critical,CA:TRUE", "-addext", "keyUsage=critical,keyCertSign,cRLSign")
    ssl("x509", "-in", name+".pem", "-outform", "DER", "-out", name+".der")
(certs/"leaf.ext").write_text("basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\n"
                            "extendedKeyUsage=serverAuth\nsubjectAltName=DNS:"+host+"\n")
(certs/"intermediate.ext").write_text("basicConstraints=critical,CA:TRUE,pathlen:0\n"
                                    "keyUsage=critical,keyCertSign,cRLSign\n")
ssl("req", "-new", "-newkey", "rsa:2048", "-nodes", "-keyout", "leaf.key",
    "-out", "leaf.csr", "-subj", "/CN="+host)
ssl("x509", "-req", "-in", "leaf.csr", "-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial",
    "-out", "leaf.pem", "-days", "2", "-sha256", "-extfile", "leaf.ext")
ssl("req", "-new", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes",
    "-keyout", "ec-int.key", "-out", "ec-int.csr", "-subj", "/CN=Phase14 intermediate")
ssl("x509", "-req", "-in", "ec-int.csr", "-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial",
    "-out", "ec-int.pem", "-days", "2", "-sha256", "-extfile", "intermediate.ext")
ssl("req", "-new", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes",
    "-keyout", "ec-leaf.key", "-out", "ec-leaf.csr", "-subj", "/CN="+host)
ssl("x509", "-req", "-in", "ec-leaf.csr", "-CA", "ec-int.pem", "-CAkey", "ec-int.key", "-CAcreateserial",
    "-out", "ec-leaf.pem", "-days", "2", "-sha256", "-extfile", "leaf.ext")
(certs/"ec-chain.pem").write_bytes((certs/"ec-leaf.pem").read_bytes()+(certs/"ec-int.pem").read_bytes())
fixture = certs/"relay-fixture.json"
fixture.write_text(json.dumps({"directory":str(certs),"hostname":host},indent=2)+"\n")
env = os.environ.copy()
for key in ["NODE_OPTIONS", "NODE_PATH", "GOOGLE_APPLICATION_CREDENTIALS", "FIREBASE_TOKEN",
            "FIREBASE_SERVICE_ACCOUNT", "FIREBASE_DATABASE_URL", "SSLKEYLOGFILE", "NODE_COMPILE_CACHE", "NODE_DEBUG", "NODE_DEBUG_NATIVE"]:
    env.pop(key, None)
env["PHASE18_TLS_FIXTURE"] = str(fixture.resolve())
pin = json.loads((root/"backend/ingestion-phase11/runtime-pin.json").read_text())
if hashlib.sha256(node.read_bytes()).hexdigest() != pin["windows_x64"]["sha256"]:
    raise RuntimeError("Node executable does not match pin")
run = subprocess.run([str(node), "--test", "--test-reporter=tap",
                      str(here.parent/"test/origin.test.cjs")], env=env,
                     capture_output=True, text=True, timeout=90)
output = run.stdout+run.stderr
(here/"integration-output.txt").write_text(output, encoding="utf-8")
counts = {key:int(value) for key,value in re.findall(r"^# (tests|pass|fail|skipped) (\d+)$", output,re.M)}
summary = {"exit_code":run.returncode, "counts":counts, "scope":"Native BearSSL and actual Windows localhost TLS only; no Funnel or modem"}
(here/"integration-results.json").write_text(json.dumps(summary,indent=2)+"\n")
print(json.dumps(summary,indent=2))
if run.returncode:
    print(output[-5000:])
temp.cleanup()
raise SystemExit(run.returncode)
