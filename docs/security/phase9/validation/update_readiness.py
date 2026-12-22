"""Refresh only affected Phase9 checks after a preparation-helper change."""
from pathlib import Path
import subprocess,re,json
p=Path(__file__).resolve().parent
r=subprocess.run(["node","--test","--test-reporter=tap",str(p/"readiness.test.cjs")],cwd=p,capture_output=True,text=True,timeout=60)
out=r.stdout+r.stderr;(p/"phase9_readiness-output.txt").write_text(out)
counts={k:int(v) for k,v in re.findall(r"# (tests|pass|fail|skipped) (\d+)",out)}
report=json.loads((p/"test-results.json").read_text())
for suite in report["suites"]:
 if suite["suite"]=="phase9_readiness":suite.update(exit_code=r.returncode,tests=counts.get("tests"),passed=counts.get("pass"),failed=counts.get("fail"),skipped=counts.get("skipped",0),scope="Offline readiness/token model + actual read-only SQLite receipt composition")
report.update(passed=sum(x["passed"] or 0 for x in report["suites"]),failed=sum(x["failed"] or 0 for x in report["suites"]),skipped=sum(x["skipped"] for x in report["suites"]),all_passed=all(x["exit_code"]==0 and x["tests"] is not None for x in report["suites"]))
(p/"test-results.json").write_text(json.dumps(report,indent=2)+"\n")
print(json.dumps({"phase9_tests":counts,"total_passed":report["passed"],"all_passed":report["all_passed"]},indent=2))
raise SystemExit(r.returncode)
