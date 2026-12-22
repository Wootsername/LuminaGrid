# Super Admin logical user ID migration

Draft approval reference `SUPER-ADMIN-USER-ID-MIGRATION-20261130-01`. This is a separate change from unified runtime integration. No migration, Auth mutation, rule change or Hosting deployment was performed.

## Read-only findings

- Production `/user/s001` exists with `user_id=s001`, role `super`, and status `Active`. It has no `auth_uid` field. Exactly one key in `/authz` maps to `s001` with the same active `super` role. Use that key as the candidate Auth UID. It has no device authorization mapping. The worker's targeted Auth lookup returned `auth/insufficient-permission`; confirm the UID using the operator's existing authenticated session or a separately authorized exact-UID read before execution. Keep the UID and other account fields in protected evidence.
- `/user/u004` was absent with no authorization mapping to it. A production data scan found `s001` only in the source profile key, its `user_id`, and that one `authz` mapping. No exact `s001` or `u004` values were found in notifications, maintenance records or other branches. Recheck at execution time. Preserve historical references if any appear and stop for a revised scope.
- No hardcoded `s001` was found in the active checkout outside excluded generated artifacts. Login and page authorization resolve the Firebase Auth UID through `authz/{uid}`, load the matching active profile, and check its role against the page allowlist. The profile must match the authorization role and logical ID. The optional profile `auth_uid`, if present, must match the signed-in UID. ID prefixes are not used to assign privileges. `_nextUserId` uses the `uNNN` pattern only for allocating the next ID, so concurrent provisioning must pause during the migration.
- The deployed RTDB rules matched the frozen digest and contain neither ID literal. Own mapping reads are authorized by `auth.uid`. Own profile reads use equality with `authz/{uid}/user_id`. The rules have a separate issue: role validators on `user` and `authz` allow `admin`, `electrician`, and `finance`, and many privileged rules check `admin` without recognizing `super`. A Super Admin menu entry does not prove permission for the underlying Firebase action. The current rules do not establish full administrative access for `super`. Record existing role capabilities before migration. If expanded Super Admin access is required, review and approve a separate role rules change with tests for every affected capability, including denials for other roles. Keep the role as `super`; changing it to `admin` would alter application routing and permissions.

## Proposed atomic change

1. Confirm the operator's current authenticated UID matches the unique active `super` mapping. Record a read-only access baseline for sign-in, own mapping and profile, role-only routes, relevant administrative reads, and the deployed permission predicates for backend actions. Resolve any mismatch with the required Super Admin capabilities before approving the migration.
2. Temporarily pause user creation and administrative profile edits. Reconfirm that the destination remains empty, the source profile and mapping have the recorded values, the UID has no device mapping, and the reference inventory still matches. Capture the exact before values and scoped digests in protected storage.
3. Use a separately authorized trusted RTDB context. Apply a single atomic conditional operation at the common ancestor. The operation must recheck the source, destination, mapping and reference inventory against the approved snapshot at commit. A trusted root transaction with strict preconditions can do this by copying the current root and applying only the three leaf changes below. Return no update on precondition failure. Verify with a diff that every other path in the candidate is identical to the transaction input before returning it. An ordinary browser update is unsuitable with the current role validators.

| Path | Change |
| --- | --- |
| `/user/u004` | Copy the complete original profile and change only its `user_id` to `u004`. |
| `/authz/{same Firebase Auth UID}/user_id` | Change `s001` to `u004`. |
| `/user/s001` | Remove the superseded profile key in the same commit. |

4. Read back all three paths and compare untouched branches to the protected baseline. Require Active status and role `super` on both the profile and the mapping. Reload the operator session or sign out and sign in using the existing credentials. Confirm the same UID, new logical ID, same role-only pages and the pre-migration permission matrix. Test the operation and its inverse in a Firebase Emulator with synthetic identities before applying it to production. Firebase Auth stays outside the transaction and is not modified.

## Rollback

Use a single conditional inverse operation. Require `/user/s001` absent, `/user/u004` equal to the recorded post-migration profile, and the same Auth UID still mapped to `u004`. Also check for any new `u004` references. Stop for review if a profile edit or new reference would be lost. Restore the exact captured `/user/s001` profile, set that UID mapping back to `s001`, and remove `/user/u004` in the same commit. Read back the three paths, reload the authenticated session, and verify the original UID, role and access. Never recreate the Auth user or restore an old snapshot over unrelated Firebase state.
