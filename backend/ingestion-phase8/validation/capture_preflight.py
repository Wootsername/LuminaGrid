"""Read-only availability assessment; no credential values or cloud requests."""
from pathlib import Path
import os,json,hashlib
p=Path(__file__).resolve().parent.parent;root=p.parents[1]
report={
 "scope":"Local source/evidence availability only; zero live Firebase or cloud inspection requests",
 "physical_identity":{"operator_declared":"Node1","logical_intent":"node001","firebase_key":"1","numeric_sid":1,"cryptographic_board_attestation":"NOT VERIFIED"},
 "staging_project":"NOT VERIFIED","staging_database":"NOT VERIFIED","staging_region":"NOT VERIFIED","ingestion_endpoint":"NOT VERIFIED",
 "deployed_staging_rules":"NOT VERIFIED","deployed_production_rules":"NOT VERIFIED","cloud_iam":"NOT VERIFIED",
 "service_identity_expected":{"uid":"phase7-ingress","service_claim":"telemetry-ingress","environment_claim":"phase7-staging","token_type":"ordinary Firebase Authentication ID token; Firebase verifies actual authenticity"},
 "actual_token_issuer":"NOT VERIFIED","actual_token_refresh":"NOT VERIFIED","runtime_credential_isolation":"NOT VERIFIED",
 "credential_environment_presence":{k:bool(os.environ.get(k)) for k in ["FIREBASE_SERVICE_ACCOUNT","GOOGLE_APPLICATION_CREDENTIALS","FIREBASE_DATABASE_URL","FIREBASE_TOKEN"]},
 "local_admin_credential_file_present":(root/"backend/serviceAccountKey.json").is_file(),
 "candidate_rules_sha256":hashlib.sha256((p/"rules/emulator-only.rules.json").read_bytes()).hexdigest(),
 "candidate_is_deployed":False,
 "allowed_paths":["sensor_reading/{trustedSid}/{reading_id}","streetlight/{trustedSid}/last_seen"],
 "prohibited_paths":["user","authz","device_authz","maintenance_record","fault_report","energy_monthly","backend_state","streetlight/{sid}/status"],
 "physical_signing_execution":"NOT VERIFIED","physical_combined_tls_resources":"NOT VERIFIED","nvs_power_loss_behavior":"NOT VERIFIED",
 "persistent_host_volume":"NOT VERIFIED","node_sqlite_runtime_approval":"NOT VERIFIED",
 "first_hardware_mode":"authenticated receipt-only; no submit/accept/storage calls",
 "first_staging_write":"NOT AUTHORIZED / NOT EXECUTED","production_write":"NOT ATTEMPTED"
}
(p/"validation/staging-preflight.json").write_text(json.dumps(report,indent=2)+"\n")
print(json.dumps({"cloud_prerequisites":"NOT VERIFIED","candidate_rules":"local emulator only","credential_environment_presence":report["credential_environment_presence"],"local_admin_credential_file_present":report["local_admin_credential_file_present"],"live_requests":0},indent=2))
