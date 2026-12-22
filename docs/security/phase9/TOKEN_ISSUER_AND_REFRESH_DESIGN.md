# Restricted token issuer and refresh design

No real Firebase service user, custom claims, refresh token, device secret or broker identity was issued. Genuine Firebase ID-token behavior against the current adapter is NOT VERIFIED: no staging project/identity or authorized cloud session exists.

## Confirmed current adapter and Phase9 gap

backend/ingestion-phase7/src/firebase-adapter.cjs::checkToken checks JWT shape/algorithm, expected project audience/issuer, UID phase7-ingress, service=telemetry-ingress, environment=phase7-staging and device!=true. It does not verify signature, expiry or real session revocation; Firebase must enforce those. Its getIdToken and fetch stages are bounded and it rejects opaque Admin/database secrets.

createRestrictedFirebaseAdapter::call currently adds auth=<token> to the URL. This matches the documented Firebase ID-token REST mechanism, but violates Phase9's stricter no-token-in-URL requirement. A passing characterization test confirms the gap without printing a token or contacting Firebase. The original adapter remains unchanged.

Firebase documents OAuth2 access-token Bearer headers separately from Firebase ID-token query authentication. Do not assume replacing the query with an ID-token Bearer header on ordinary REST works, or switch to privileged OAuth/Admin credentials. [Firebase REST authentication](https://firebase.google.com/docs/database/rest/auth).

Redacting logs is necessary but does not remove a token from a URL; an egress proxy that still constructs that query is not a complete solution to this requirement. This blocks a future Firebase-writing runtime, not a receipt-only process with no Firebase credential or dispatch capability.

## Recommended next implementation, separate review required

Retain the ordinary Firebase Auth identity, Rules boundary, original Engine and durable ledger. Evaluate a Firebase client SDK adapter pinned to reviewed versions, using authenticated WebSockets/transactions rather than REST token-query URLs. Inspected installed @firebase/database code separates its WebSocket connection URL from auth frames/header, but also contains a REST fallback with auth query parameters and optional App Check query data. Therefore merely installing the SDK is insufficient.

The future adapter must force and verify WebSocket-only transport, prohibit REST/long-poll fallbacks and SDK debug logging, use memory-only Auth persistence, and instrument URLs to prove no ID/refresh/App Check tokens appear. Do not disable an approved App Check policy merely to avoid its query transport; resolve transport privacy while preserving the reviewed enforcement. No SDK transport migration is implemented or claimed verified here.

Preserve conditional-create semantics and exact matching-existing-value checks for readings; preserve monotonic heartbeat transactions and durable receipt completion only after verified remote effects. Re-review transaction automatic retries, cancellation, reconnect, lease budget and revocation races; the current REST attempt budgets cannot simply be assumed for SDK operations. Re-run all collision/concurrency/crash/lost-acknowledgment tests before replacing the adapter.

An alternative ID-token header transport is only a research option until official support and an authorized genuine-token read-only cloud test establish its behavior. No unsupported header assumption is treated as a fix.

## Issuer boundary

After separate authorization, a trusted provisioning authority creates the intended service UID/claims in the isolated staging project. Its Admin/minting privileges must never be supplied to ingestion or ESP32. A restricted broker delivers only a short-lived custom sign-in artifact scoped to that service user; the approved client Auth SDK exchanges it over verified HTTPS and keeps session/refresh material in memory. Define broker caller authentication using an operator-approved workload/host identity; no broker hostname or credential is invented.

If a protected service-user refresh mechanism is chosen instead, restrict its secret to the approved staging UID/project, store it outside source under access-controlled secret management, and document revocation/recovery. Never use a Firebase API key alone as authentication. No credentials in query parameters, environment dumps, command arguments, logs, stack causes or diagnostic reports; only allowlisted event/status metrics.

Expected ID-token aud is the actual staging project ID, iss is https://securetoken.google.com/<actual-staging-project-id>, sub is phase7-ingress, with the two required claims. Device HMAC identity remains separate; the ESP32 never receives this service token.

## Cache/refresh/failure policy

- Validate issuer/audience/UID/claims/signature/expiry using the approved authenticated exchange/verifier; local JWT decoding alone is insufficient.
- Keep a bounded in-memory lease cache, refresh at least60seconds before expiry, single-flight concurrent refresh, and bound exchange AND verification deadlines.
- On refresh failure/expiry, fail closed; never reuse an expired token, public fixture, Admin credential or another project's token.
- Invalidate cache/generation on revocation so a late in-flight refresh cannot restore the old lease. Device Ledger.revoke/rotate/recover is a different control and remains required.
- Treat Firebase401/403 as permission/session evidence, not a reason to loosen Rules. Retain pending operation/body/IDs and return no false commit. Define bounded invalidation/refresh and alerting; do not retry indefinitely.
- Firebase ID tokens normally last about an hour; refresh-token revocation is not proof that an already issued ID token is instantly unusable everywhere. Verify actual service revocation latency and authorization controls; do not promise immediate global revocation. [Firebase session lifecycle](https://firebase.google.com/docs/auth/admin/manage-sessions).

validation/token-lease-model.cjs is an offline proposal model, not an issuer, signature verifier, deployed provider or adapter integration. Tests cover cache refresh, stale leases, revocation, timeout, in-flight invalidation and safe logging. Its injected verifier uses fixtures; it does not establish genuine Firebase authentication.

## Required genuine-token verification

Once staging and an existing authorized service identity are available: independently obtain the token through the protected mechanism on the trusted host, verify claims without copying its value to the report, perform only an approved allowed-path read and protected-path denial, test wrong-project/expired/revoked behavior, inspect all request URLs/logs, and record UTC/identity category/statuses. No token value or response data belongs in this repository. A live write requires later separate authorization.
