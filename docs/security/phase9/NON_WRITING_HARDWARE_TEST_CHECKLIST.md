# First non-writing Node1 hardware test checklist

PREPARED ONLY. No deployment, provisioning, upload, physical connection or live database write is authorized/executed by Phase9.

## Prerequisites before requesting hardware-test authorization

- [ ] Owner-approved staging project/instance/region and real service hostname are independently verified; production project/aliases are excluded.
- [ ] Current deployed staging/production Rules, inherited permissions and IAM have authorized read-only evidence. Unknown fields remain NOT VERIFIED.
- [ ] A dedicated receipt-only service configuration has been reviewed; no normal telemetry ingestion route, public admin endpoint or synthetic public credential is available.
- [ ] Use only a pre-provisioned existing ledger through a read-only view. No startup fixture provisioning, schema initialization, missing-ledger fallback or write-capable ledger methods.
- [ ] No Firebase runtime credential, Admin SDK/ADC/minting key or dispatch-capable storage adapter in this process. Apply OS/network isolation as reviewed.
- [ ] Pause and independently confirm all recovery/dispatch workers are quiescent, including other hosts/processes. Controller does not start recovery, but cannot stop an independent worker elsewhere.
- [ ] Node1 real test-only credential is separately authorized and securely provisioned; exact node001/"1"/1 binding is independently checked.
- [ ] Actual endpoint CA/chain/fingerprint/full-host/SNI/Host/TLS1.2 proof is complete; operator DNS/UTC workaround is explicitly limited to this lab test.
- [ ] Firmware provider/profile changes and final artifact are reviewed. Changing networkCredentialProvisioned alone is not sufficient.
- [ ] Upload authorization is separate; preserve original production and verified diagnostics. Record no private identifiers/secrets in public evidence.
- [ ] Heap, stack, timeouts, one-operation journal and modem/session cleanup have a controlled observation/recovery plan.

## Independent before/after evidence

An authorized operator records private checksums/counts of devices, nonces, requests/outbox and selected Firebase sensor_reading/last_seen values. Do not put private records or operation IDs in chat/reports. Confirm no unrelated writes/recovery can occur during the test window.

The prepared validation/read-only-receipts.cjs opens DatabaseSync readOnly with query_only, refuses a missing store, exposes only registry/receipt reads and has no dispatch-capable storage. It is an offline-tested preparation helper, not a deployed bootstrap. Tests also deliberately mutate the old Controller mode and prove this composition still cannot admit/write. Review its adoption separately.

## One authorized run, no write

1. Verify physical Node1 and the approved sketch/credential/endpoint artifact. UART2RX16/TX17, modem9600, Serial115200 and existing carrier/session protections remain.
2. Use trusted independent UTC and freshly resolved approved-host public IPv4 under the Phase8 bounded laboratory procedure. Numeric routing must not replace TLS identity. Do not repeat old Phase4/5 endpoint diagnostics.
3. Preserve one operation's body/timestamp/reading ID/request ID before transmission. Sign fresh authentication UTC/nonce. No automatic retries or sample relabeling.
4. Require valid TLS chain and exact hostname, then the Phase7-contract request at the reviewed receipt-only service.
5. Expected unknown-operation result is HTTP404 with code receipt_not_found after valid HMAC and trusted Node1 sid checks. Invalid key/version/revocation must fail; Node1->sid3 and Node3->sid1 are denied in synthetic tests.
6. A404 alone proves nothing: wrong-route404, proxy404, untrusted TLS or a different body is not device authentication. Correlate complete TLS evidence, reviewed service policy and allowlisted service decision(status404 only after authenticated receipt lookup); do not publish protected response bodies or signatures. The existing generic event/status logger alone cannot distinguish all404 sources; the reviewed bootstrap should add an allowlisted authenticated-receipt-miss decision event after HMAC/sid verification, without IDs, signatures or body data.
7. Existing COMPLETE receipt may return200 without a new write; pending receipt may return202 without dispatch.503/disconnect is ambiguous and must never generate a replacement operation.
8. Verify zero nonce admissions, new operation rows, outbox transitions, telemetry creations, heartbeat changes and diagnostic-triggered recovery. A pre-existing pending row must remain pending and undispatched.
9. Verify TLS/TCP/owned GPRS cleanup, restored observed attachment/modes and no disturbance of pre-existing sessions. If uncertain, mark cleanup NOT VERIFIED and let the operator isolate/recover the modem; no automatic reset.
10. Record only safe Serial/status/heap/timing/cleanup fields and independently reviewed no-write comparison. Physical HMAC/cleanup milestones become verified only from that operator evidence.

Stop on any mismatched identity/host/CA/time, unexplained data change, active recovery worker, journal uncertainty, credential leakage, unexpected route or request retry. Do not loosen Rules, bypass certificates, enable modem SSL or run normal telemetry POST to make it pass.

A later measured staging telemetry write remains separately authorized under FIRST_STAGING_WRITE_BLOCKERS.md and the preserved Phase8 first-write checklist.
