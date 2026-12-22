"""Offline synthetic root CA + SAN leaf for localhost; keys never printed."""
from pathlib import Path
import tempfile,subprocess,json
p=Path(__file__).resolve().parent.parent;out=Path(tempfile.mkdtemp(prefix="LuminaGrid-Phase8-TLS-"))
openssl=r"C:\Program Files\Git\usr\bin\openssl.exe"
def command(*args):
 r=subprocess.run([openssl,*args],cwd=out,capture_output=True,text=True)
 if r.returncode:raise RuntimeError("Synthetic TLS fixture generation failed")
command("req","-x509","-newkey","rsa:2048","-nodes","-sha256","-days","2","-keyout","ca.key","-out","ca.pem","-subj","/CN=LG8 LOCAL SYNTHETIC CA","-addext","basicConstraints=critical,CA:TRUE")
command("req","-new","-newkey","rsa:2048","-nodes","-keyout","leaf.key","-out","leaf.csr","-subj","/CN=ingest.luminagrid.test")
(out/"leaf.ext").write_text("basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\nsubjectAltName=DNS:ingest.luminagrid.test\n")
command("x509","-req","-in","leaf.csr","-CA","ca.pem","-CAkey","ca.key","-CAcreateserial","-out","leaf.pem","-days","2","-sha256","-extfile","leaf.ext")
command("req","-x509","-newkey","rsa:2048","-nodes","-sha256","-days","2","-keyout","wrong.key","-out","wrong.pem","-subj","/CN=UNTRUSTED SYNTHETIC CA")
(p/"validation/tls-fixture.json").write_text(json.dumps({"directory":str(out),"host":"ingest.luminagrid.test","scope":"offline localhost only; private keys in temporary storage"},indent=2)+"\n")
print("Offline root CA/SAN leaf prepared; no keys printed.")
