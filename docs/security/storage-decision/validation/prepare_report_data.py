"""Reproducible planning arithmetic only; not measured cloud usage or a quote."""
from pathlib import Path
import json,hashlib,re
p=Path(__file__).resolve().parent;root=p.parents[3]
items=[]
for seconds in [2,15,60]:
 n=4*30*86400//seconds
 a=n*200/1e9;b=n*1000/1e9
 items.append({"sample_interval_seconds":seconds,"nodes":4,"days":30,"records":n,"telemetry_GB_assuming_200B":a,"firebase_ledger_GB_assuming_1000B":b,"B_combined_GB":a+b,"A_firebase_GB":a,"A_local_ledger_GB_planning":b,"B_download_GB_if_4096B_per_record":n*4096/1e9,"cloud_run_request_fee_only_USD_example":max(0,n-2000000)/1000000*0.40})
(p/"capacity-estimates.json").write_text(json.dumps({"assumptions":{"telemetry_bytes":200,"ledger_bytes_per_operation":1000,"bytes_per_B_record_download_sensitivity":4096,"decimal_GB":True,"retention":"30 days; instantaneous/full retained footprint, not time-integrated billing","cloud_run":"Illustrative request component only using2M allowance and0.40/million; region/account/CPU/memory/retries/broker/workers not priced"},"scenarios":items},indent=2)+"\n")
paths=[*sorted((root/"backend/ingestion-phase7/src").glob("*.cjs")),*sorted((root/"backend/ingestion-phase8/src").glob("*.cjs")),*sorted((root/"backend/ingestion-phase10/src").glob("*.cjs"))]
paths += [root/s for s in ["backend/energy-worker.js","backend/energy-service.js","backend/fault-worker.js","backend/fault-service.js","backend/ingestion-phase7/rules/staging-ingress.rules.json","docs/security/phase7/ADR-007.md","docs/security/phase8/ARCHITECTURE_AND_OPERATIONS.md","docs/security/phase9/TOKEN_ISSUER_AND_REFRESH_DESIGN.md","docs/security/phase9/HOSTING_AND_DURABILITY_DECISION.md","docs/security/phase10/PHASE10_IMPLEMENTATION_REPORT.md","docs/security/phase10/HOSTING_AND_RECOVERY.md"]]
index=[]
for f in paths:
 content=f.read_bytes();text=content.decode("utf-8")
 index.append({"path":f.relative_to(root).as_posix(),"bytes":len(content),"sha256":hashlib.sha256(content).hexdigest(),"functions":sorted(set(re.findall(r"(?:async\s+)?function\s+(\w+)\s*\(",text))),"sections":re.findall(r"^#{1,3} (.+)$",text,re.M)})
(p/"source-review-index.json").write_text(json.dumps({"scope":"Reviewed source/protocol/worker and prior decision evidence; no credentials printed","files":index},indent=2)+"\n")
print(json.dumps({"source_files_indexed":len(index),"planning_scenarios":len(items)}))
