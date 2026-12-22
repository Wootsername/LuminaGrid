"""Generate a short-lived localhost-only synthetic certificate; never print its private key."""
from pathlib import Path
import subprocess,os,json,tempfile
p=Path(__file__).resolve().parent.parent
out=Path(tempfile.mkdtemp(prefix="LuminaGrid-Phase7-TLS-"))
openssl=Path(r"C:\Program Files\Git\usr\bin\openssl.exe")
r=subprocess.run([str(openssl),"req","-x509","-newkey","rsa:2048","-sha256","-days","2","-nodes","-keyout",str(out/"localhost.key"),"-out",str(out/"localhost.pem"),"-subj","/CN=localhost","-addext","subjectAltName=DNS:localhost,IP:127.0.0.1"],capture_output=True,text=True)
if r.returncode:raise SystemExit("Synthetic localhost certificate generation failed")
(p/"validation/tls-fixture.json").write_text(json.dumps({"directory":str(out),"synthetic_localhost_only":True,"private_key_printed":False},indent=2)+"\n")
print("Short-lived synthetic localhost TLS fixture prepared; private key remains in temporary storage.")
