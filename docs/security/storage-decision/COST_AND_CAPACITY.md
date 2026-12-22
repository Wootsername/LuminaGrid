# Four-node cost and capacity comparison

Planning date: 2026-11-18. USD examples, no purchase/quote/account access. Actual staging region, billing and usage are NOT VERIFIED. validation/capacity-estimates.json is reproducible arithmetic from prepare_report_data.py, not a billing forecast or measured GPRS throughput.

## Fixed hosting and storage

| Component | A: SQLite plus Firebase | B: Firebase operation ledger |
|---|---|---|
| Gateway |Single supervised persistent host|Same host is possible; stateless serverless is possible only after porting the writer/recovery/provider|
| Example host |DigitalOcean2GiB/1vCPU/50GiB,$12/month|Same$12 if VM retained; removing SQLite alone saves no VM fee if other processes still require it|
| Example weekly host images |20%=$2.40/month|Same if VM retained; serverless instead needs its own backup/recovery plan|
| Baseline host+images example |$14.40/month|Could avoid fixed host fee, but compute/recovery/secret/token services remain|
| Durable ledger storage |SQLite uses host disk; no separate SQLite license/service fee|Additional RTDB stored bytes, reads/downloads and backups|
| Application Firebase data |Existing telemetry/status/energy/fault paths|Same, plus private ledger/index/receipt state|

The current published VM and backup rates support these examples; they exclude domain, separate consistent encrypted application backups, taxes, extra disk/traffic, monitoring and credential broker. Host images alone are not a consistent SQLite backup procedure. [VM pricing](https://www.digitalocean.com/pricing/droplets), [backup pricing](https://www.digitalocean.com/pricing/backups).

RTDB Spark lists1GB stored,10GB/month downloads and100 simultaneous connections. Blaze lists1GB no-cost storage then$5/GB, and360MB/day no-cost downloads then$1/GB. It is not Firestore per-document read/write pricing. [Firebase pricing](https://firebase.google.com/pricing).

## Sampling and retained footprint sensitivity

Assume30days, four nodes,200bytes telemetry per reading and a planning allowance of1000bytes additional private ledger/index/receipt data per operation. These are payload/storage approximations; the reduced emulator model measured602bytes per retained completed operation. Real JSON keys, indexes, backup copies and old code's storage overhead differ.

| Sample interval | Records/month | A Firebase telemetry GB | B additional Firebase ledger GB | B combined GB |
|---|---:|---:|---:|---:|
|2seconds|5,184,000|1.0368|5.1840|6.2208|
|15seconds|691,200|0.13824|0.69120|0.82944|
|60seconds|172,800|0.03456|0.17280|0.20736|

A also needs local ledger capacity and safe retention; it does not make those bytes disappear. At a sustained retained6.2208GB, B's storage component above the1GB allowance would be roughly$26.10/month before other app data. This is a steady footprint illustration, not first-month billing: actual stored usage grows and billing is time-dependent. A's illustrative1.0368GB telemetry footprint has roughly$0.18/month storage above that allowance, before other app data. At15/60seconds either may fit the storage allowance if all other data fits. No sampling rate or retention was changed.

Downloads are a larger uncertainty than row size. As a sensitivity example only,4096RTDB-downloaded bytes per accepted B operation gives21.23GB/month at2seconds,2.83GB at15seconds,0.71GB at60seconds. Connection/TLS overhead and retries also count; daily allowances and traffic bursts prevent an exact monthly subtraction. [RTDB billing details](https://firebase.google.com/docs/database/usage/billing).

Do not forecast B using the unbounded aggregate-CAS experiment as a production design: repeated full-history exchanges grow with history. Guarded leaf fanout and indexed recovery can avoid that client-transfer pattern, but require additional security/state-machine work.

The existing energy worker processNode reads all sensor_reading/{sid} each pass. The fault worker claimNode/applyEvent transact at the database root. Repeated scans/root transactions and dashboard traffic can dominate cost for EITHER architecture; storing an additional B ledger in that root adds contention/read exposure. Source: backend/energy-worker.js::processNode; backend/fault-worker.js::createFaultWorker. No worker/schema modification was made.

## Serverless comparison

B may have lower fixed infrastructure cost if a reviewed stateless gateway and durable event/scheduled recovery replace the VM. Cloud Run request-based pricing has a2million monthly request allowance; an example list rate above that is$0.40/million requests, with CPU/memory/network billed separately and regional/account conditions. For5.184million requests the request component alone is about$1.27; it is NOT the full monthly bill. [Cloud Run pricing](https://cloud.google.com/run/pricing).

Retries, receipt polling, CPU time, minimum instances, secrets, issuer/broker, scheduler/triggers, build/image/log storage, backups and independently hosted fault/energy workers are additional factors. Functions/Cloud Run deployment and billing eligibility must be reviewed; no guaranteed free hosted architecture is claimed.

A could share one appropriately isolated host across small pilot services, but receipt-only must retain its separate credential/capability boundary. A root-compromised host defeats that OS separation. B can reduce host-management work later, while adding cloud state-machine, Rules and IAM maintenance.

## Decision implication

Cost alone can favor optimized B at low traffic with serverless hosting. A is recommended for THIS completed implementation because it avoids replacing validated replay/recovery and keeps cloud ledger privileges out of the receipt-only phase. That recommendation includes a small fixed-host operating cost and mandatory runtime/backup work. If the owner cannot fund or operate persistent local storage, revisit B explicitly instead of placing SQLite on ephemeral disk.

Before continuous four-node operation, approve real sampling/retention, measure complete request/retry/worker traffic, and choose capacity/budget alerts from measured usage. Four nodes does not imply a small record count at a2-second interval. No energy totals, worker polling intervals or historical production records were reset.
