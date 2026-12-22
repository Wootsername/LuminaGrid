"""Record Phase8 isolated policy unit tests separately from HTTPS/emulator evidence."""
from pathlib import Path
import subprocess,json,re
p=Path(__file__).resolve().parent.parent
r=subprocess.run(["node","--test","--test-reporter=tap","test/controller.test.cjs"],cwd=p,capture_output=True,text=True)
output=r.stdout+r.stderr
(p/"validation/unit-output.txt").write_text(output)
def count(label):
 m=re.search(r"# "+label+r" (\d+)",output);return int(m[1]) if m else None
result={"exit_code":r.returncode,"tests":count("tests"),"passed":count("pass"),"failed":count("fail"),"skipped":count("skipped"),"scope":"Controller policy with synthetic ledger/disk model, no HTTPS or Firebase"}
(p/"validation/unit-results.json").write_text(json.dumps(result,indent=2)+"\n")
print(json.dumps(result,indent=2))
raise SystemExit(r.returncode)
