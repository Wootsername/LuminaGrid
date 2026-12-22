"""Run the isolated unit/model and real localhost HTTPS suites and record exact counts."""
from pathlib import Path
import subprocess,json,re
p=Path(__file__).resolve().parent.parent
subprocess.run(["python",str(p/"validation/prepare_tls.py")],check=True)
results=[]
for name,file in [("protocol_and_disk_model","unit.test.cjs"),("actual_localhost_https","https.test.cjs")]:
 r=subprocess.run(["node","--test","--test-reporter=tap","test/"+file],cwd=p,capture_output=True,text=True)
 output=r.stdout+r.stderr
 (p/("validation/"+name+"-output.txt")).write_text(output,encoding="utf-8")
 def count(label):
  m=re.findall(r"# "+label+r" (\d+)",output);return int(m[-1]) if m else None
 results.append({"suite":name,"exit_code":r.returncode,"tests":count("tests"),"passed":count("pass"),"failed":count("fail"),"skipped":count("skipped")})
(p/"validation/test-results.json").write_text(json.dumps({"node":subprocess.check_output(["node","--version"],text=True).strip(),"suites":results},indent=2)+"\n")
print(json.dumps(results,indent=2))
raise SystemExit(any(x["exit_code"] for x in results))
