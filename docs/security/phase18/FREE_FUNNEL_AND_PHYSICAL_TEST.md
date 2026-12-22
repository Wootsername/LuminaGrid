# Phase 18 future free Funnel and single physical test

**Prepared locally. Public and physical use remain BLOCKED.** Reuse the installed Windows Tailscale client. Keep all new expenditure at PHP 0. The lab origin is a separate disposable process. The Phase 12 protected service and NTFS storage decision remain unchanged.

## Authorizations and gates

1. **Owner-only free account verification.** Confirm eligible Personal Free status with no card, paid trial, add-on, auto-upgrade or billing activation, and confirm usable existing cellular data. Check the existing assigned `.ts.net` hostname privately. The Windows client was already installed and had zero active local Funnel allowances at the last read-only Phase 17 check. No current account approval, public endpoint, issuer chain or static IP was invented. [Tailscale pricing](https://tailscale.com/pricing), [Prior client inspection](../phase17/FREE_ROUTE_AND_OWNER_RUNBOOK.md)
2. **Approve the reversible board plan and physical build.** Confirm inventory and known-good restore, no irreversible changes, an authorized no-coredump SDK, the actual reviewed profile, binary hashes and actual stack/heap margin. Only then separately authorize an app-only hardware upload as applicable. [Restoration checklist](FIRMWARE_RESTORATION.md)
3. **Authorize certificate issuance and custody separately.** Use the actual assigned hostname, official `tailscale cert` file issuance and owner consent to the public certificate transparency entry. Verify the exact leaf SAN, private key match, chain, independent root DER pin, expiry and secure key custody. Confirm the actual chain against the pinned ESP32 TLS engine. Use the protected lab origin only on WSL IPv4 loopback. Verify exact TLS 1.2, SNI and Host and strict parser behavior over the real local Windows-to-WSL path. Check effective unprivileged process isolation, loopback/egress policy, no Firebase capability and disabled core/debug dumps. Practice listener teardown locally before any public rule. [Tailscale certificate setup](https://tailscale.com/docs/how-to/set-up-https-certificates), [Protected certificate verification procedure](../phase16/REAL_CERTIFICATE_AND_RAW_FUNNEL_CHECKLIST.md)
4. **Authorize private provisioning and one window.** Approve the protected stdin/USB handoff utility and short authorization timing. Generate a fresh nonfixture key only under separate approval. Leave the host disarmed until ready. Designate a monitor to stop the exact forwarding rule immediately and no later than five minutes. Verify no conflicting rule. Keep the pinned nonsecret hostname exact and every live secret private. [One-shot handoff](CREDENTIAL_HANDOFF.md)

## Future execution and verification

1. Start the approved owner-lab origin on `127.0.0.1:8443` under the pinned unprivileged WSL process. Test loopback and safe shutdown first. With specific public approval and a separate operator ready, the foreground raw Windows command is:

~~~text
tailscale funnel --tcp=443 tcp://127.0.0.1:8443
~~~

Use no TLS termination, HTTP proxy, header injection, background mode or PROXY protocol. Confirm actual TLS with the approved FQDN from an authorized external non-tailnet client while authentication remains disarmed. If that fails, withdraw public access before attempting Node 1. [Raw TCP documentation](https://tailscale.com/docs/reference/tailscale-cli/funnel)
2. Enter the approved modem power-cycle marker, trusted UTC and a fresh public A answer obtained outside the tailnet. The Phase 18 firmware requires operator IPv4 for TCP routing even when DNS works. Keep the actual hostname for certificate identity, SNI and HTTP `Host`. Respect the 120-second address age and the public window limit. Observe actual GPRS and verified TLS. Coordinate the verified-TLS readiness signal with the host and board provisioning exactly once. Send the single signed request.
3. Require the board's TLS chain and hostname verification, HTTP 404 with exact `receipt_not_found` body for the assigned request ID, and one corresponding `authenticated_receipt_not_found` event in the isolated window. Correlate through the sole approved request and timing. The server log contains no ID or key. Confirm the lab listener had no SQLite or Firebase connection, no telemetry/heartbeat/nonce/outbox mutation, and verified modem cleanup. A generic 404, missing or ambiguous evidence, and any lost response require review before any new attempt.
4. Withdraw immediately on success or fault. End foreground mode and remove the exact rule if still present:

~~~text
tailscale funnel --tcp=443 tcp://127.0.0.1:8443 off
~~~

Verify local rule removal, stop and verify the origin listener is closed, and independently check external verified TLS can no longer reach the origin. DNS retention and TCP accept/reset alone do not verify this. Retire credentials, stop both processes, power down safely and perform the preapproved app restore. Record only redacted evidence. None of these owner operations were executed in Phase 18.
