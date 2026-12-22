"""Fresh local test certificates; all keys remain in task Temp, prior fixtures unchanged."""
from pathlib import Path
import os,subprocess,tempfile,json
p=Path(__file__).resolve().parent
openssl=r"C:\Program Files\Git\usr\bin\openssl.exe"
def command(out,*args):
 r=subprocess.run([openssl,*args],cwd=out,capture_output=True,text=True)
 if r.returncode:raise RuntimeError("Offline certificate fixture creation failed")
seven=Path(tempfile.mkdtemp(prefix="LuminaGrid-StorageReview-P7TLS-"))
command(seven,"req","-x509","-newkey","rsa:2048","-nodes","-sha256","-days","2","-keyout","localhost.key","-out","localhost.pem","-subj","/CN=localhost","-addext","subjectAltName=DNS:localhost,IP:127.0.0.1")
eight=Path(tempfile.mkdtemp(prefix="LuminaGrid-StorageReview-P8TLS-"))
command(eight,"req","-x509","-newkey","rsa:2048","-nodes","-sha256","-days","2","-keyout","ca.key","-out","ca.pem","-subj","/CN=PHASE10 LOCAL SYNTHETIC CA","-addext","basicConstraints=critical,CA:TRUE")
command(eight,"req","-new","-newkey","rsa:2048","-nodes","-keyout","leaf.key","-out","leaf.csr","-subj","/CN=ingest.luminagrid.test")
(eight/"leaf.ext").write_text("basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\nsubjectAltName=DNS:ingest.luminagrid.test\n")
command(eight,"x509","-req","-in","leaf.csr","-CA","ca.pem","-CAkey","ca.key","-CAcreateserial","-out","leaf.pem","-days","2","-sha256","-extfile","leaf.ext")
command(eight,"req","-x509","-newkey","rsa:2048","-nodes","-sha256","-days","2","-keyout","wrong.key","-out","wrong.pem","-subj","/CN=UNTRUSTED LOCAL CA")
(p/"tls-fixtures.json").write_text(json.dumps({"phase7":{"directory":str(seven),"synthetic_localhost_only":True},"phase8":{"directory":str(eight),"host":"ingest.luminagrid.test","scope":"offline localhost only"}},indent=2)+"\n")
print("Fresh synthetic localhost fixtures prepared without changing prior test artifacts.")
