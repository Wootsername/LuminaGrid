"""Static candidate comparison only. No deployed export exists without cloud access."""
from pathlib import Path
import json,hashlib
p=Path(__file__).resolve().parent;root=p.parents[3]
names=["docs/security/phase6/candidate-direct-auth.rules.json","docs/security/phase6/candidate-ingress-boundary.rules.json","backend/ingestion-phase7/rules/staging-ingress.rules.json","backend/ingestion-phase8/rules/emulator-only.rules.json"]
items=[]
for name in names:
 f=root/name;data=f.read_bytes();rules=json.loads(data)["rules"];grants=[]
 def walk(node,path):
  if not isinstance(node,dict):return
  for key in [".read",".write"]:
   if node.get(key) not in [None,False,"false"]:grants.append({"path":path,"kind":key,"condition":node[key]})
  for key,value in node.items():
   if not key.startswith("."):walk(value,path.rstrip("/")+"/"+key)
 walk(rules,"/")
 items.append({"file":name,"sha256":hashlib.sha256(data).hexdigest(),"root_read":rules.get(".read"),"root_write":rules.get(".write"),"grants":grants})
result={"deployed_staging_rules":"NOT VERIFIED","deployed_production_rules":"NOT VERIFIED","cloud_export_obtained":False,"candidates":items,"phase7_phase8_identical":items[2]["sha256"]==items[3]["sha256"],"confirmed_gaps":["Phase6 ingress-service UID differs from Phase7 phase7-ingress","Heartbeat monotonicity and full calendar/freshness require service/adapter; not enforced by candidate alone","Candidate service token can address registered nodes; per-device HMAC isolation is in ingestion registry","Heartbeat candidate does not require numeric sid pattern","No cloud ancestor grants can be assessed without deployed export"]}
(p/"rules-comparison.json").write_text(json.dumps(result,indent=2)+"\n")
print(json.dumps({"deployed_rules":"NOT VERIFIED","local_candidates_compared":len(items),"phase7_phase8_identical":result["phase7_phase8_identical"],"root_write_grants":[x["root_write"] for x in items]},indent=2))
