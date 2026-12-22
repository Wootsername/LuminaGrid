# Remaining operator decisions and costs

No procurement, public route, operational secret, deployment or upload is authorized by this phase. These are the four minimum decisions needed for the first real non-writing Node 1 run.

| Decision | What the owner needs to approve |
|---|---|
| 1. Host and spend | Use the proposed 2 GiB DigitalOcean Basic x64 SGP1 VM and two separate 5 GiB devices, or name the reviewed Lightsail substitute. Name the host operator and approve the final budget, billing duration, encrypted off-host backup and cleanup owner. |
| 2. Domain and exposure | Provide one owner-controlled subdomain and name its DNS/certificate custodian. Approve DNS-01 and independently verified trust material. Approve only the specific bounded TCP 443 staging window after actual host acceptance. |
| 3. Independent authority and key custody | Name the offline signer, separate current-head authority, backup/restore owner and Node 1 key and board custodians. Approve protected independent retention and the private provision/revoke ceremony. The VM restore operator alone must not be able to choose a stale current head. |
| 4. Physical run | After the first three gates have evidence, approve the exact isolated firmware artifact for the identified physical Node 1, its secure provisioning and upload, and one non-writing signed receipt query. Record the operator, rollback, retirement and redacted evidence plan. |

**Planning cost:** USD 13.00/month for the recommended VM and two volumes, or USD 15.40 with optional weekly boot backups. Data backups, taxes, domain/DNS fees, and unusual traffic are additional. The Lightsail alternative starts at USD 13.60/month for the VM and two minimum disks, before backups and other charges. An existing approved domain may have no incremental registration cost. Request an actual account/region quote before committing. [Provider decision and cost sources](HOSTING_PROVIDER_DECISION.md)

No Firebase staging project, database, Firebase charge or service credential is a prerequisite for the receipt-only test. To authorize writing later, review the Phase 7 startup contention repair and the Phase 9 authenticated SDK transport, then approve the separate staging Firebase project, credentials, Rules/IAM and write acceptance. The existing Firebase adapter remains unchanged. [Phase 9 writing credential blocker](../phase9/TOKEN_ISSUER_AND_REFRESH_DESIGN.md)
