# Dashboard Working and Offline counts release

## Published preview

Under `LUMINAGRID-DASHBOARD-COUNTS-RELEASE-20261130`, the candidate was published to [preview-heartbeat-counts](https://luminagrid-cf8c4--preview-heartbeat-counts-2qrw6vc3.web.app/dashboard.html), version `ac37b7f53f049cc0`. Firebase reported expiration at 15:25:40 Manila on December 7, 2026. All 34 public HTTP responses matched their approved SHA-256 values. The rollback bundle and previous preview remain available.

The Hosting CLI registered the preview's Auth domain for sign-in. The before/after read-only production Firebase baselines matched, including the rules digest, monitored record and worker digests, reading counts `1313 / 529 / 12 / 9` and all four historical SID 2 records. There were zero unresolved receipts and no open telemetry run at release. Evidence is in `hosted-verification.json`, `firebase-before.json` and `firebase-after.json` in the local package directory. All four physical node heartbeats exceeded the 10-minute timeout at release. A subsequent inventory verified that demo pole P-005 has no heartbeat and is also counted as Offline, so the expected all-idle view is Total 5, Working 0 and Offline 5. Authenticated rendering verification is pending a check in the operator browser.

The release and its rollback are prepared locally under `%LOCALAPPDATA%\LuminaGrid\hosting-counts-release-20261130`. The manifest lists 34 public assets. The candidate and rollback differ only in `js/dashboard.js`. The candidate counts expired or missing heartbeats as Offline, ahead of the operational status used for Working and Faulty. Node detail still displays the stored operational status.

The package was built from the previously verified public preview, pinned to its reviewed dashboard digest. It contains Hosting configuration and explicit public files. It contains no RTDB rules, backend, device credentials, user data, or database export. The candidate dashboard SHA-256 is `f0ddc34d2e3b6002334d48912953a9ae5ddfd3d60ad14ad8c173e6b781ff79fd`.

## Proposed deployment

The approved deployment used the following preview channel command. Retain the previous preview for comparison.

```powershell
$release = Join-Path $env:LOCALAPPDATA 'LuminaGrid\hosting-counts-release-20261130'
Push-Location (Join-Path $release 'candidate')
try {
    firebase hosting:channel:deploy preview-heartbeat-counts --project luminagrid-cf8c4 --expires 7d
} finally {
    Pop-Location
}
```

Verify the candidate dashboard hash against the manifest. Open the new preview in the authenticated operator session. Confirm P-001/P-002 age to Offline without changing their stored status, and check that each fresh P-003/P-004 counts as Working only while its heartbeat is fresh and its operational status is Active. If all nodes have expired heartbeats while production is closed, expect Working zero. Do not send telemetry just to validate the frontend. Check the deployed RTDB rules digest through the read-only runtime readiness command.

If the preview needs rollback, return users to the existing preview or redeploy the `rollback` folder to the new preview channel with the same preview command. A primary Hosting promotion would be a separate change and should record the primary site's current version for rollback before deployment.
