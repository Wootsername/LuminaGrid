# LuminaGrid ingestion storage decision review

Start with [ADR-STORAGE.md](ADR-STORAGE.md).

Recommendation: A, retain SQLite delivery/replay ledger plus Firebase application data for the current four-node pilot, with mandatory patched-runtime, persistent-storage and credential-transport acceptance. This is a review decision, not a deployment/migration approval.

- [FIREBASE_ALTERNATIVE.md](FIREBASE_ALTERNATIVE.md): feasible Firebase-backed ledger, conditional transactions/guarded fanout, outbox and revocation boundaries.
- [COST_AND_CAPACITY.md](COST_AND_CAPACITY.md): dated primary sources, fixed host versus serverless tradeoff and reproducible four-node sizing assumptions.
- [IMPLEMENTATION_PLAN.md](IMPLEMENTATION_PLAN.md): concrete gated plan for A and safe cutover requirements if B is later selected.
- [TEST_EVIDENCE.md](TEST_EVIDENCE.md):253 final passing checks, experimental scope and unavailable evidence.
- [CHANGED_FILES.md](CHANGED_FILES.md): exact new-file list and preservation.
- validation/test-results.json, experiment-observations.json, preservation-report.json and created-files.json: machine-readable evidence.

All new code is LOCAL VALIDATION ONLY. lab-model.cjs is not an approved adapter, public service or migration. lab.rules.json is not a complete deployable Rules policy. They require localhost demo emulator guard and contain only public synthetic fixtures/mock credentials.

From repository root on this already prepared workstation:

~~~
python docs/security/storage-decision/validation/run_validation.py
python docs/security/storage-decision/validation/prepare_report_data.py
python docs/security/storage-decision/validation/preservation.py
python docs/security/storage-decision/validation/finalize_evidence.py
~~~

The full runner needs installed original Phase7 dev tools/cached emulator, Java21, Node24, Python, Git OpenSSL and the existing Phase8 native binary. It generates disposable local certificates in task Temp and maps original certificate fixture imports only in test-process memory. Prior source, validation outputs and Arduino artifacts are not rewritten. No installation, firmware compilation, hardware test or cloud request is performed.

After a full run, --experiments-only reruns only the new28 experiments, retaining that same review's225 original regression records. Do not count initial/intermediate failed harness results as final passes; their history is retained separately.

The three source experiment files exercise selected RTDB mechanisms, not an assembled production B implementation. A successful emulator test does not establish cloud IAM/genuine-token behavior, token URL privacy, Linux durability or cellular timing. Real staging remains NOT CONFIGURED and all cloud/physical evidence remains NOT VERIFIED.

No existing firmware/backend/dashboard/Rules/cloud configuration was changed. No migration or live Firebase write occurred.
