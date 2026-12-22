# LuminaGrid Phase 12 validation report

Phase 12 is locally complete. The protected launcher authenticated synthetic Node 1 against an independently approved disposable receipt snapshot over real localhost TLS. It rejected stale snapshots and invalid credentials, and the receipt requests left the approved database byte-for-byte intact. Option A remains the provisional architecture for the four-node pilot.

The integration preserves the original Phase 10 listener, Phase 7 HMAC wire format, Phase 11 runtime and snapshot guard, and SQLite ledger schema. The signed binding preserves the owner's intended physical Node 1 mapping to node001 and streetlight 1. Synthetic Node 3 is separate and the reused production firmware remains configured as node003.

## Integrated launcher

| Control | Implementation and evidence |
|---|---|
| Executable and runtime | `src/runtime.cjs::preflight` matches the absolute supplied executable and running file identity, checks SHA-256, invokes the Phase 11 runtime probe, verifies the actual SQLite source/version and enforces the 3.51.3 minimum. Windows and Linux x64 both ran Node 24.22.3 and SQLite 3.54.1. The installed 24.14.0 executable was refused. |
| Independent authorization | `src/approval.cjs::createApprovalSource` reads a protected current generation and exact manifest digest outside the snapshot mount. A separately pinned Ed25519 public PEM verifies the detached signature. It checks endpoint, HMAC audience, validity window, key commitments, exact device bindings and revocation state. |
| Rollback and read-only data | `src/service.cjs::startProtectedReceipt` requires an existing closed Phase 11-approved file, no sidecars, stable file identity, full digest match and exact registry agreement before listener creation. It delegates to the unchanged Phase 10 read-only SQLite/database authorizer and inode-bound lock. |
| Credential leasing | `src/provider.cjs::createProtectedProvider` reads an exact 32-byte key from a bounded regular file, rejects known public fixture values and validates the signed key commitment. It rechecks current approval, expiry and snapshot identity after key I/O. There is no reusable secret cache. Temporary buffers are cleared on the supported code paths and Phase 10 clears its own copy. |
| Linux layout | `src/linux-layout.cjs::loadLinuxLayout` only permits an unprivileged Linux process, distinct local ext4 device IDs for snapshot and current authority, approved fixed paths and protected file/directory ownership and permissions. No synthetic launcher mode is available in `src/cli.cjs`. |
| Linux deployment review | The disabled unit checks the exact executable checksum before invocation, requires both mounts and independent owner approval, uses a dedicated unprivileged identity, and declares read-only mounts, localhost egress, caps, shutdown and supervised restart. The supplied profile is disabled and has no hostname, root pin or operational key references. |

The Linux executable digest was derived from `bin/node` in the verified Phase 11 archive and matched the running binary through `/proc/self/exe`. The upstream archive SHA-256 and Windows executable SHA-256 remain in the unchanged Phase 11 pin. Both runtime probes reported SQLite source ID `2026-10-16 14:45:20 555e07ef33f69a0957d24d8e555b702464a131d6f1607f4c3c1e4551e8e6ca76`. Node continues to emit its SQLite experimental API warning. Current global Node was not replaced. [Node release and checksums](https://nodejs.org/en/blog/release/v24.22.3) · [SQLite release and source ID](https://www.sqlite.org/releaselog/3_54_1.html) · [Phase 11 exact pin](../../../backend/ingestion-phase11/runtime-pin.json)

## Approval and key failure behavior

- Startup refuses missing or wrong current approval, mismatched generation or digest, untrusted signature, private signing PEM, invalid window, endpoint mismatch, missing snapshot or sidecars. Active key files must be available and match their signed digest before the listener starts.
- A schema-valid older snapshot and its valid older signed manifest cannot select their own approval. Keeping the newer independent head blocked both an old ledger alone and a restored ledger-plus-package set. The approved revocation remained enforceable.
- Current approval is checked before and after bounded key reads. Missing authority fails closed for that request. Observed supersession or expiry retires the running generation even if an old head later reappears or the wall clock moves back. After process restart the independent current authority must still be trustworthy.
- During a concurrent rotation, tests paused after reading the old key and changed the current head. The request was denied after the provider rechecked authority. A request already past its final authority check can still finish its read-only response. The operator uses an explicit drain to establish the cutover boundary.
- Key absence, digest substitution, wrong credential/version and revocation failed authentication. Recovering a briefly unavailable key source required new bytes to pass current checks. Timeouts did not authorize an operation, and provider errors did not print raw error text. A direct test observed leased buffer clearing after the evaluator turn. Buffer wiping is best effort in a managed runtime and does not substitute for host memory isolation.

All authorization material was generated for disposable localhost tests. The Ed25519 mock signer, HMAC keys and TLS private files stayed in lab memory and temporary directories as appropriate. The mock current-head source was a separate fixture path. It models independent authority but does not demonstrate backup-domain separation or production custody.

## Receipt and process results

The positive case required both HTTP 404 `receipt_not_found` and the safe `authenticated_receipt_not_found` decision after HMAC and sid validation. Tests denied both cross-node directions, preserved the same nonce/request/registry rows and snapshot hash, and rejected stale runtime and public-listener configuration.

A fresh receipt process loaded no Phase 7 engine or writable ledger module and no Firebase adapter. Instrumented network APIs recorded zero outbound calls. The listener exposes only the Phase 10 receipt capability. Telemetry, heartbeat mutation, nonce admission, outbox dispatch, provisioning and recovery are absent. Tests verified clean stop and restart, refusal of a competing launch, and refusal of a stale lock after actual abrupt termination until the isolated owner reviewed and removed that lock.

## Test results

| Suite | Windows | Ubuntu WSL |
|---|---:|---:|
| Phase 7 protocol/durability | 59 | |
| Phase 7 HTTPS | 9 | |
| Phase 7 RTDB emulator | 15 | |
| Phase 8 policy | 6 | |
| Phase 8 RTDB integration | 26 | |
| Phase 8 existing native executable | 47 | |
| Phase 9 readiness and token model | 36 | |
| Phase 10 receipt-only | 63 | 63 |
| Phase 11 SQLite durability | 7 | 7 |
| Phase 12 protected receipt | 17 | 17 |
| **Final suite executions passed** | **285** | **87** |

Final totals have zero failures and zero skips. The Windows first pass had one failure in the existing Phase 7 concurrent-admission test, which reported a child exit without its underlying error. The unchanged 59-test suite passed on a separate rerun. The cause of the first exit remains unverified. That initial failure is retained in evidence. The native checks ran the existing executable and did not compile firmware. WSL also passed the existing non-root read-only permission drill and static validation of a temporary copy of the disabled unit with local executable paths.

[Windows summary](../../../backend/ingestion-phase12/validation/test-results.json) · [Windows initial summary](../../../backend/ingestion-phase12/validation/initial-test-results.json) · [WSL summary](../../../backend/ingestion-phase12/validation/linux-results.json) · [Exact changed files and preservation](CHANGED_FILES.md)

## Conditions before any staging or physical test

The positive test used the actual Phase 12 composition and Phase 10 receipt server with a mock independent source and disposable localhost TLS. The production Linux CLI path remains disabled. Effective systemd confinement, independently recoverable approval custody, protected operational key handling, real hostname and trust chain, hosted power-loss behavior and physical Node 1 authentication remain **NOT VERIFIED**. See the concrete steps and acceptance evidence in [host and Node 1 checklist](HOST_AND_NODE1_CHECKLIST.md).

The Firebase-writing service remains outside this integration. Staging Firebase is unconfigured. The existing ID-token-in-URL behavior remains a separate writing blocker, with the supported authenticated SDK transport review still pending. There were no live Firebase operations, credential issuance, deployments, host purchases, production changes, or firmware uploads. [Phase 9 token design](../phase9/TOKEN_ISSUER_AND_REFRESH_DESIGN.md)
