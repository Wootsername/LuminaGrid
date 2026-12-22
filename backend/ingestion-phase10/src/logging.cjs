'use strict';
const decisions=new Set(['authenticated_receipt_not_found','authenticated_receipt_committed','authenticated_receipt_pending','authenticated_receipt_conflict','authenticated_receipt_revoked','invalid_signature','revoked_key','unknown_device','wrong_key_reference','wrong_key_version','missing_key_reference','missing_key','wrong_streetlight','wrong_route','invalid_operation','internal_failure','public_fixture_key_rejected','service_stopping','concurrency_limited','http_host_rejected','tls_identity_rejected','tls_rejected','connection_limited','request_rejected']);
function decisionLog(logger,decision,status){
 const safe=decisions.has(decision)?decision:'internal_failure';
 const event=Object.freeze({event:'receipt_decision',decision:safe,status:Number.isInteger(status)&&status>=100&&status<=599?status:null});
 try{logger(event);}catch{}
}
module.exports={decisionLog};
