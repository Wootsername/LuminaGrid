# Isolated Stage 10 diagnostic candidate

Prepared under `LUMINAGRID-CAPSTONE-COMPLETION-AUDIT-20261129`. Existing launchers, firmware, runtime files, ledgers and verdicts retain their qualified versions. These files provide offline instrumentation and tests. Production entry points have not been rewired.

Run from the repository root with Node 24 and the existing MSVC installation.

```powershell
node --test docs/deployment/phase60/stage10-runtime/diagnostics/test-persistent-audit.cjs docs/deployment/phase60/stage10-runtime/diagnostics/test-http-adapter.cjs
```

`persistent-audit.cjs` opens a new caller-selected JSONL file with exclusive creation. Each record is synchronously written and fsynced. The session ID, monotonic elapsed time, UTC time, sequence, PID and validated request/receipt identifiers allow correlation without copying HTTP payloads or headers. The field allowlist excludes authentication tokens, HMAC keys, signatures, nonces, passwords, recipient numbers, free-text errors and nested proofs. Unknown fields and unknown diagnostic codes are omitted.

Use the exported wrappers at the corresponding entry points in an isolated caller.

| Hook | Placement and evidence |
|---|---|
| `audit.request(submit)` | Wrap the request handler before authentication. Writes request arrival and the eventual HTTP result. A thrown processing error is recorded without its text. |
| `audit.authentication(authenticate)` | Wrap the existing authentication function. Records its actual return or rejection. A 403 response alone supplies no proof of successful authentication. |
| `audit.record(event)` | Use the existing runtime log callback to preserve admission, confirmation, worker, cutoff and rejection events through the allowlist. |
| `audit.summary(status)` | Supply receipt-to-request mappings before recording worker events. The receipt sequence remains available if a mapping is not yet known. |
| `audit.close(status)` | Record settled counts and process termination, then close the file. An abrupt exit leaves the last durable event and no fabricated termination or successful receipt. |

The current Windows launcher suppresses most gateway diagnostics. Deploying these hooks requires a separate review of a concrete runtime candidate. The candidate should use a private Windows ACL directory and forward the log directly from the origin, independently of IPC. Logging failure must close admission. The exported functions propagate I/O errors. Transported untrusted fields must never be passed to console or generic JSON serialization.

The native test runner reads the frozen Phase 60F `writeAndReadHttp` method directly from the original .ino and substitutes it into a temporary C++ fixture. It removes the C++ override specifier so the method can be hosted without Arduino. The HTTP parser and transport types come from the existing firmware headers. The test uses scripted clock, TLS and socket methods. No replacement HTTP algorithm is used.

Eight native cases exercise delayed acceptance with success, a zero-byte response, delayed acceptance consuming the shared 20-second deadline, an incomplete response, closure before a response, closure during a response, rejected acceptance and a partial write ending in failure. Four logger cases exercise actual Phase 7 authentication, redaction, unqualified errors and process termination. The combined diagnostic suite passes 12/12.

The fixtures verify application behavior for supplied conditions. They do not emulate SIM800L RF, the ESP_SSLClient internal engine or carrier delivery and do not establish a cause for live02b. A complete HTTP 200 in this adapter is an HTTP framing outcome. The normal caller must still validate its authenticated receipt. No node firmware correction is justified by these tests.

The separately authorized final Node 2 investigation adds `node2-staging.cjs` and `run-node2-final.ps1`. This staging-only candidate integrates the logger without editing the qualified production runtime. It has no Firebase client, provisions only a new isolated local Node 2 ledger, rejects telemetry with 403, and caps staging requests at three. The seven added network tests use synthetic HMACs and ephemeral loopback ports.

The physical session closed at readiness checks with zero probes. See the [actual closeout](../../stage10-evidence/NODE2-FINAL-TRANSPORT-TROUBLESHOOT-20261129.md). The runner is retained as evidence and must not be automatically relaunched.
