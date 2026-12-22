# Free Funnel feasibility

**Conditional fit for one supervised test at PHP 0 in new costs. Public use remains blocked.** Keep Option A from Phase 14. For this test, the protected receipt-only service needs SQLite and no Firebase access.

| Item | Assessment |
| --- | --- |
| Account | Tailscale currently lists Personal at $0 indefinitely for eligible individual noncommercial use, with up to six users. Tailscale documents Personal enrollment through a supported identity provider using a public-domain personal account. A custom-domain signup ordinarily starts a trial. Confirm eligibility for the owner's actual use. An institutional signup or educational discount alone does not establish a free Personal plan. |
| Payment | The documented personal signup path goes through identity-provider sign-in and plan enrollment. Tailscale documents payment details in the paid-upgrade flow. This supports a no-payment path, but the owner's actual plan and payment prompt have **NOT VERIFIED** status. The owner must confirm Personal and zero due without adding a payment method, activating billing, or relying on a trial. Reject the account if any of these are required. |
| Included hostname | Use the assigned machine FQDN inside the tailnet's `.ts.net` domain. Record the actual FQDN privately and approve it for publication in certificate transparency before issue. No custom domain is needed. |
| Raw public TCP | The documented `--tcp` mode is available on 443, 8443 and 10000. Use public 443 and local TCP 8443. Funnel routes TLS using SNI and relays to the service. Keep PROXY protocol disabled. The origin presents the TLS chain and receives the exact HTTP/1.1 bytes. |
| Preconditions and limits | Funnel is beta, available on all plans, and requires a supported CLI, MagicDNS, HTTPS and an allowed Funnel node attribute. Official docs describe non-configurable bandwidth limits and list no numeric Funnel bandwidth or session allowance. Public callers need no Tailscale account. The service's own bounds remain important even in a one-shot window. |
| Lifetime | Prefer a foreground rule under human supervision. The background option can survive restart. Withdraw the exact rule and verify outside reachability ends. Temporary Windows/WSL interruptions, relay performance and actual carrier routing remain unverified. |

[Tailscale pricing](https://tailscale.com/pricing), [Personal signup](https://tailscale.com/docs/how-to/quickstart), [SSO providers](https://tailscale.com/docs/integrations/identity), [paid upgrade billing flow](https://tailscale.com/docs/account/manage-plans/upgrade-plan), [Funnel requirements](https://tailscale.com/docs/features/tailscale-funnel), [raw TCP syntax and shutdown](https://tailscale.com/docs/reference/tailscale-cli/funnel).

## Placement and follow-through

Plan one Tailscale daemon inside the existing Ubuntu WSL 2 instance, beside the protected listener. This keeps the route at `127.0.0.1:8443` within WSL. Actual Windows-to-WSL loopback TLS worked in Phase 15, but the same-WSL plan does not depend on that forwarding. Tailscale documents WSL support and warns about nested Windows and WSL daemons and WSL MTU. Review installed versions and use one authorized daemon. The local checks found no Tailscale CLI in either environment. No installation, account, public rule or public DNS test was executed. [Tailscale on WSL 2](https://tailscale.com/docs/install/windows/wsl2), [Microsoft WSL networking](https://learn.microsoft.com/windows/wsl/networking), [Local evidence](../../../backend/ingestion-phase15/validation/local-results.json).

The owner must also confirm the existing Smart SIM has usable data in the window without a new payment. Report a budget blocker if the account or cellular path cannot operate within PHP 0. [Remaining blockers](REMAINING_ZERO_COST_BLOCKERS.md).
