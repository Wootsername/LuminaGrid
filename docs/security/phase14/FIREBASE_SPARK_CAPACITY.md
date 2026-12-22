# Firebase Spark capacity for a later four-node writing pilot

The receipt-only test uses zero Firebase connections, storage and downloads. For a future writing pilot, Firebase currently publishes **1 GB stored**, **10 GB downloaded per month** and **100 simultaneous RTDB connections** on Spark. Spark allows one RTDB instance per project. Spark needs no payment method. Model the whole project, including existing traffic, before approving any new telemetry. Downloads include protocol and TLS overhead, including some denied traffic. [Firebase pricing](https://firebase.google.com/pricing), [RTDB billing and bandwidth](https://firebase.google.com/docs/database/usage/billing), [RTDB limits](https://firebase.google.com/docs/database/usage/limits)

## Planning model

Four nodes, one reading per node per interval, 30 days, 200 stored bytes per reading as an **unmeasured** sizing assumption. Figures use decimal GB and omit other records, metadata, indexes, historical data and overhead.

| Interval | New readings per 30 days | Illustrative stored readings |
| --- | ---: | ---: |
| 2 seconds | 5,184,000 | 1.037 GB |
| 15 seconds | 691,200 | 0.138 GB |
| 60 seconds | 172,800 | 0.035 GB |

Even the 60-second scenario can exceed download quota with the current worker. For example, 15-second full sweeps of a four-node set growing linearly from zero to 34.56 MB would carry about 2,986 GB of application data in a month **if each sweep downloaded the whole dataset**. The energy worker's watch default is 15 seconds and it reads the entire `sensor_reading/<sid>` subtree each pass. The fault worker bounds its normal latest-reading query and uses root-level transactions on transitions, bootstrap and recovery. Actual SDK caching, wire usage, reconnect bursts, users, dashboard reads, root transactions, retention and existing consumption remain **NOT VERIFIED**. [Energy worker](../../../backend/energy-worker.js), [Fault worker](../../../backend/fault-worker.js)

A four-node receipt/ingestion host plus small operator and dashboard usage is plausible within the 100-connection limit if the nodes only connect to ingestion and backend processes reuse their RTDB connection. Actual concurrent connections must be measured. Spark feasibility for writing is conditional on bounded incremental reads, measured realistic traffic and conservative storage/retention limits. Before requesting approval for a writing pilot, use emulator fixtures to count reads and data shape, then verify staging usage only after explicit approval. Budget safely below each limit, add a manual cutoff before capacity is reached, and keep Spark. No billing upgrade is in scope. Preserve approved existing production records when designing retention.

Separate writing prerequisites remain the Phase 9/13 Firebase ID-token-in-URL blocker (supported authenticated SDK transport review) and the Phase 13 writable SQLite startup race (`SQLITE_BUSY` / `SQLITE_BUSY_RECOVERY` before the existing busy timeout). Neither arises in the Phase 14 receipt path. [Phase 13 concurrent admission evidence](../phase13/CONCURRENT_ADMISSION_FAILURE_INVESTIGATION.md), [Phase 13 host report](../phase13/PHASE13_HOST_READINESS_REPORT.md)
