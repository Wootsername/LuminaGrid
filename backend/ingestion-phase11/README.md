# Phase 11 runtime and durability validation

See the [full Phase 11 report](../../docs/security/phase11/PHASE11_VALIDATION_REPORT.md) and [host and recovery acceptance](../../docs/security/phase11/HOST_AND_RECOVERY.md).

The pinned candidate is Node 24.22.3 x64 and SQLite 3.54.1. Read runtime-pin.json for both official downloads and expected SHA-256 values. Download the release files to a private working directory and verify the recorded SHA-256 before executing or extracting anything. On this workstation the validation runner expects the release files in `%LOCALAPPDATA%\Temp\LuminaGrid-Phase11-Node-24.22.3`, with names `node.exe` and `node-v24.22.3-linux-x64.tar.xz`. The scripts pin the executables by path and leave the installed Node and project package configuration in place.

Run from the repository root:

~~~powershell
python backend/ingestion-phase11/validation/run_windows.py
python backend/ingestion-phase11/validation/run_wsl.py
python backend/ingestion-phase11/validation/finalize.py
~~~

The Windows runner uses the existing Java 21, cached RTDB emulator, Phase 7 dev dependencies, Git OpenSSL and Phase 8 native test executable. It regenerates disposable TLS files and overrides previous certificate fixture imports in memory. The Linux runner uses the existing Ubuntu WSL distro, ext4 /var/tmp, openssl, Python and a private user/mount namespace for its bounded ENOSPC exercise. It never installs a package or starts the proposed systemd service.

For the optional Linux sync trace, run `validation/trace_sync.sh <absolute verified Linux archive>` in Ubuntu WSL. It extracts the Ubuntu strace package and its libunwind runtime dependency to a private lab directory and filters the observed sync calls. See validation/linux-sync-output.txt for the execution evidence.

`src/runtime-probe.cjs` asserts the embedded version and source ID, and detects the SQLite APIs under test. `src/snapshot-guard.cjs` is an isolated read-only preflight component for an independently approved receipt image. The protected staging driver and approval source still need explicit integration and validation on the intended host. The existing Phase 10 service, Firebase adapter, ledger schema and all firmware are outside this phase's change scope.

Validation artifacts, including failed initial attempts, are under validation/. The Windows global Node version remained 24.14.0. See [preservation and exact additions](../../docs/security/phase11/CHANGED_FILES.md).
