"""Disposable localhost TLS materials only; never print private keys."""
from pathlib import Path
import tempfile,subprocess,json
p=Path(__file__).resolve().parent
out=Path(tempfile.mkdtemp(prefix="LuminaGrid-StorageReview-TLS-"))
openssl=r"C:\Program Files\Git\usr\bin\openssl.exe"
def run(*args):
 r=subprocess.run([openssl,*args],cwd=out,capture_output=True,text=True)
 if r.returncode:raise RuntimeError("Local TLS fixture generation failed")
run("req","-x509","-newkey","rsa:2048","-nodes","-sha256","-days","2","-keyout","ca.key","-out","ca.pem","-subj","/CN=PHASE10 OFFLINE CA","-addext","basicConstraints=critical,CA:TRUE")
run("req","-new","-newkey","rsa:2048","-nodes","-keyout","leaf.key","-out","leaf.csr","-subj","/CN=receipt.phase10.test")
(out/"leaf.ext").write_text("basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\nsubjectAltName=DNS:receipt.phase10.test\n")
run("x509","-req","-in","leaf.csr","-CA","ca.pem","-CAkey","ca.key","-CAcreateserial","-out","leaf.pem","-days","2","-sha256","-extfile","leaf.ext")
run("req","-x509","-newkey","rsa:2048","-nodes","-sha256","-days","2","-keyout","wrong.key","-out","wrong.pem","-subj","/CN=UNTRUSTED PHASE10 CA")
(p/"tls-fixture.json").write_text(json.dumps({"directory":str(out),"hostname":"receipt.phase10.test","scope":"disposable localhost only; no actual staging certificate"},indent=2)+"\n")
print("Phase10 disposable local certificates prepared; keys remain in task Temp.")
