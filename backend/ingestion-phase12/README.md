# Phase 12 receipt host preparation

The Phase 12 launcher verifies the pinned Node executable, checks independent signed snapshot authority, and wires the protected local key provider into the existing Phase 10 receipt-only listener. The deployment directory is a disabled review package. It contains neither an operational profile nor secrets.

- `src/runtime.cjs` verifies the executable identity and embedded SQLite before database or listener startup.
- `src/service.cjs` validates the approval and snapshot, checks bindings and active key files, then invokes the unchanged Phase 10 bootstrap.
- `src/approval.cjs` requires a protected current generation and exact approval digest. It verifies an Ed25519 signature from a separate public trust anchor.
- `src/provider.cjs` reads one bound key at a time, validates it, and rechecks current authority before leasing the bytes to Phase 10.
- `src/linux-layout.cjs` and `src/cli.cjs` select the fixed Linux layout and only accept an explicitly approved staging start.
- `deployment/` provides the disabled profile, unprivileged systemd unit, and executable checksum.

Reproduce the local evaluation from the repository root:

~~~powershell
python backend/ingestion-phase12/validation/run_windows.py
python backend/ingestion-phase12/validation/run_wsl.py
python backend/ingestion-phase12/validation/finalize.py
~~~

The runners use the verified Phase 11 Windows executable and Linux archive in the existing Phase 11 temporary directory. They use the already installed Phase 7 emulator tooling, Java, Git OpenSSL and the Phase 8 prebuilt native test executable. Ubuntu WSL uses its existing ext4 /var/tmp, openssl and systemd-analyze. TLS fixtures and dynamically generated test HMAC keys and approval signer are confined to disposable test processes and private lab directories. Windows fixture ACLs are outside the hosting access-control claim.

The documented targeted reruns, initial results and final outputs are included with the [report](../../docs/security/phase12/PHASE12_VALIDATION_REPORT.md). See the [deployment and Node 1 checklist](../../docs/security/phase12/HOST_AND_NODE1_CHECKLIST.md) for protected storage layout, format and real-host acceptance. The production CLI deliberately has no synthetic mode.
