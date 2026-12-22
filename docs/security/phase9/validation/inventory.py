"""Authorized local CLI availability only; never emit/store account names or tokens."""
from pathlib import Path
from datetime import datetime,timezone
import subprocess,os,json,shutil,re,hashlib
p=Path(__file__).resolve().parent;root=p.parents[3]
cli=root/"backend/ingestion-phase7/node_modules/firebase-tools/lib/bin/firebase.js"
env=os.environ.copy();env.pop("DEBUG",None);env["CI"]="true";env["FIREBASE_CLI_DISABLE_USAGE_REPORTING"]="true"
result={"observed_at_utc":datetime.now(timezone.utc).isoformat(),"firebase_cli_present":cli.is_file(),"gcloud_present":bool(shutil.which("gcloud") or shutil.which("gcloud.cmd"))}
if cli.is_file():
 r=subprocess.run(["node",str(cli),"login:list","--json","--non-interactive"],cwd=p,env=env,capture_output=True,text=True,timeout=30)
 try:parsed=json.loads(r.stdout)
 except Exception:parsed={}
 accounts=parsed.get("result")
 result.update(login_list_exit=r.returncode,login_list_status=parsed.get("status","NOT PARSED"),
  authorized_account_count=len(accounts) if isinstance(accounts,list) else 0,
  account_names_and_raw_cli_output_stored=False)
result["credential_environment_presence"]={name:bool(os.environ.get(name)) for name in ["FIREBASE_TOKEN","GOOGLE_APPLICATION_CREDENTIALS","FIREBASE_SERVICE_ACCOUNT","FIREBASE_DATABASE_URL"]}
adc=Path(os.environ.get("APPDATA",""))/"gcloud/application_default_credentials.json"
result["adc_default_file_present"]=adc.is_file()
result["local_service_account_file_present"]=(root/"backend/serviceAccountKey.json").is_file()
# No interactive login or unauthenticated project probing. Missing auth is evidence of access limits, not resource absence.
result.update(cloud_inventory_status="NOT VERIFIED: no authorized CLI session available",
 staging_firebase_project="NOT CONFIGURED",owner_confirmation="No approved staging environment yet; prepare the plan",cloud_resource_existence="NOT VERIFIED",
 operator_approved_project_id=None,operator_approved_database_origin=None,operator_approved_ingress_hostname=None,
 deployed_staging_rules="NOT VERIFIED",deployed_production_rules="NOT VERIFIED",
 actual_cloud_iam="NOT VERIFIED",authentication_config="NOT VERIFIED",billing_status="NOT VERIFIED",
 staging_database_region="NOT VERIFIED",genuine_firebase_id_token_test="NOT VERIFIED",
 cloud_resource_list_requests=0,rules_exports_obtained=0,cloud_changes=0)
(p/"cloud-inventory.json").write_text(json.dumps(result,indent=2)+"\n")
review=[]
for relative in ["docs/security/phase6","docs/security/phase7","docs/security/phase8","backend/ingestion-phase7","backend/ingestion-phase8"]:
 for base,dirs,files in os.walk(root/relative):
  dirs[:]=[d for d in dirs if d not in ["node_modules","dependencies","__pycache__"]]
  for name in files:
   f=Path(base)/name
   if f.suffix.lower() not in [".md",".json",".cjs",".mjs",".js",".py",".h",".cpp",".ino"]:continue
   data=f.read_bytes();text=data.decode("utf-8",errors="replace")
   review.append({"path":str(f.relative_to(root)).replace("\\","/"),"bytes":len(data),"sha256":hashlib.sha256(data).hexdigest(),"sections":re.findall(r"^#{1,3} (.+)$",text,re.M)[:40]})
(p/"source-review-index.json").write_text(json.dumps({"scope":"All source/document/evidence files under requested Phase6/7/8 roots; installed dependencies excluded; source bytes fully read without credential output","files":review},indent=2)+"\n")
print(json.dumps({"authorized_firebase_accounts":result.get("authorized_account_count"),"gcloud_available":result["gcloud_present"],"credential_environment_presence":result["credential_environment_presence"],"adc_default_file_present":result["adc_default_file_present"],"local_service_account_file_present":result["local_service_account_file_present"],"cloud_requests":0,"review_index_files":len(review)},indent=2))
