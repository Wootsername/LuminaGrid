# One authorized physical test

**BLOCKED.** Free Tailscale plan is **OWNER-CONFIRMED**. Billing was not independently audited. New spend is capped at PHP 0. Reuse the installed Windows client and leave Funnel disabled for preparation. No real certificate or device key was issued.

## Before the window

- Confirm the physical Node 1 and complete [restoration evidence](RESTORE_NODE1.md). Review the no-dump application and SHA-256, actual board compatibility, supported restoration and the otherwise empty profile. Authorize any future upload separately.
- Confirm cellular data at zero new cost. Approve the actual assigned Windows node FQDN and its appearance in Certificate Transparency. With separate issuance approval, use the documented `tailscale cert --cert-file=<protected-chain-path> --key-file=<protected-key-path> <assigned-fqdn>`. Protect Windows daemon and export custody, then transfer under reviewed ACLs to the owner-lab WSL TLS paths. Keep the leaf plus intermediates, independent CA root and private key under separate protected custody. Verify key match, exact DNS SAN, validity and root DER SHA-256 against the issuer's published material. Verify TLS 1.2 with the pinned BearSSL client and the actual chain. Keep the same DNS name for certificate verification, SNI and HTTP Host. Never target Firebase. [Tailscale HTTPS certificates](https://tailscale.com/docs/how-to/set-up-https-certificates), [Phase 16 local TLS procedure](../phase16/REAL_CERTIFICATE_AND_RAW_FUNNEL_CHECKLIST.md)
- Verify the separate Phase 18 lab origin on WSL IPv4 loopback using the actual certificate and Windows client path. Check no writer, no SQLite/Firebase, safe bounded listener and shutdown. Keep the origin disarmed. Rehearse the protected host pipe and USB handoff with dummy input on an authorized fixture. The actual device link, timing and clean shutdown of the public rule are unverified.
- Explicitly approve the one-time nonfixture credential, private handoff, public window and the operators responsible for closing it. Keys are never printed, written to persistent storage or sent to a terminal. [Existing private frame specification](../phase18/CREDENTIAL_HANDOFF.md)

## One preapproved attempt

Use the existing Windows daemon and approved foreground raw rule only after all gates pass. These commands are references and were not executed.

~~~text
tailscale funnel --tcp=443 tcp://127.0.0.1:8443
tailscale funnel status
~~~

Use raw forwarding with no PROXY header, HTTP rewriting or TLS termination. Verify external TLS while still disarmed. Enter approved modem power-cycle marker, trusted UTC and a fresh externally resolved public IPv4 for TCP routing. Identity remains the exact approved hostname. Observe GPRS and verified TLS before arming. [Funnel CLI](https://tailscale.com/docs/reference/tailscale-cli/funnel)

The operator uses one monotonic clock and a preopened, non-logging USB channel. Start the origin close to the planned run. Do not arm during registration, GPRS, TCP or TLS. Only the board's exact `[LAB] Verified TLS. Send the single private binary frame now.` signal enables handoff. Flush the single protected origin frame and EOF, await `lab_armed`, then immediately send the same binary frame to the board. Timestamp the board's pre-dial [TCP] marker as a conservative start bound for the 18-second socket deadline, after subtracting the maximum measured USB marker delivery lag. Do the same when measuring the board-ready frame window. Leave at least a rehearsed one-second reserve within the resulting frame/socket and service deadlines. If these conservative bounds cannot be inferred from a credential-free rehearsal, abort before arming. A late or absent acknowledgement, fault, failed handshake or uncertain window means retire and abort. Do not send twice.

| Existing Phase 18 bound | Effect |
| --- | --- |
| 240 s host private pipe, 300 s origin | Both run while disarmed. Abort if readiness arrives too late. |
| 75 s modem TCP and 90 s ESP32 TLS | Device-side caps. The server imposes a tighter 6.5 s handshake and 18 s whole-socket limit. These shorter server caps win. |
| 6 s board frame, 60 s server grant | Start the grant only after TLS. The frame/socket deadline still comes first. No grant extension. |

Accept only one exact authenticated HTTP 404 `receipt_not_found` for the expected operation and one matching `authenticated_receipt_not_found` safe event. Record zero writes, verified modem cleanup and redacted proof. Generic 404, silence or a lost response means ambiguous outcome and manual review before any new authorization.

Immediately stop the foreground rule and, if still present, remove the exact rule with `tailscale funnel --tcp=443 tcp://127.0.0.1:8443 off`. Check rule status, stop the lab origin, retire the only key, and confirm from an independent non-tailnet network that verified TLS cannot reach this origin. TCP accept/reset and cached DNS alone are insufficient. Restore the approved original application/settings as required.
