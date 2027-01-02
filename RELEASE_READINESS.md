# Release readiness: Specular HQ Sprint 03 to production

Production runs the Phase 00 baseline (migrations 001–063). This release takes
it to Sprint 03 (064–098). The migrations are additive, apart from six foreign
keys that change to RESTRICT, and no rows change. The deploy follows the
standing policy in CLAUDE.md.

## How it deploys (no manual steps)

1. **Gates pass in CI:** audit, typecheck, the rules suite, the build and the
   database suite.
2. **The review branch is merged** into `claude/sharp-goldberg-8n2fxx`, and
   Railway builds it. `nixpacks.toml` adds PostgreSQL 17's client tools;
   `postgresql_17` is confirmed in the package set Railway uses for Node 22.
3. **The new deployment protects production before it serves:**
   1. It takes the protection lock and freezes the board.
   2. It **drains writers at the database level**: the running Phase 00
      deployment ignores the freeze, so for the duration every other
      process's new sessions are read only and existing ones are ended. The
      bot catches up Discord messages it missed.
   3. It takes a **pinned, checked, encrypted backup** of the live database.
      The key is derived from the board's own secret, so no setup is needed.
      The backup is also kept in the `specular_backup_vault` database, where
      it survives redeploys.
   4. It restores that backup into a **temporary database**, compares it row
      by row, migrates the copy with this code, and checks every record
      against the approved transformations.
   5. It checks the live database still equals the backup, migrates, and
      checks every record again.
   6. It lets writers back in and lifts the freeze.
   7. Any failure before the migration leaves production unchanged, the new
      deploy doesn't start, and Railway keeps the old one.
4. **Railway's health check** (`/readyz`, up to 15 minutes) passes, and
   traffic switches over. GitHub's deployment status for the commit shows the
   result.

Verified here on a synthetic Phase 00 database started exactly as Railway
will start it (production, with no backup or release variables). A second
process wrote a record every 200 ms, standing in for the old deployment.

- **Drain:** 24 of its writes were refused during a window of about 5
  seconds.
- **Writes kept:** all 287 accepted writes were kept.
- **Migration:** all 35 migrations applied, and the check found every record
  preserved.
- **Backup:** it was pinned, checked, rehearsed, encrypted and in the vault.
- **Cleanup:** the database was writable again, no temporary databases were
  left, and `/readyz` returned 200.

## What only the owner can do (personal sign-in), any time after

These aren't needed for a safe deploy; each adds a layer of protection.

1. **Backblaze B2 off-site copies (about 5 minutes).**
   1. Create a **private** bucket with **Keep only the last version** and
      Object Lock **off**.
   2. Create an application key limited to that bucket (**Read and Write**).
   3. In Railway → the board service → Variables, add:
      - `BACKUP_S3_ENDPOINT` = `https://` + the bucket's endpoint;
      - `BACKUP_S3_BUCKET`;
      - `BACKUP_S3_ACCESS_KEY_ID`;
      - `BACKUP_S3_SECRET_ACCESS_KEY`.
   4. Then press **Test off-site storage** on Settings → Data protection.
2. **Railway's native Postgres backups:** the Postgres service → Backups → on
   (daily, weekly and monthly, where your plan offers them).
3. **Keep `SESSION_SECRET`** (or `BACKUP_ENCRYPTION_KEY`, if you set one) in
   your password manager: it opens the backups.

## Security review

| Item | Finding | Blocks? |
|---|---|---|
| CodeQL: password hash, `src/db/accounts.ts:20` | Hashes random 32-byte tokens, not passwords; SHA-256 is right | No (false positive) |
| CodeQL: password hash, `src/web/auth.ts:68` | In-memory constant-time comparison of the sign-in password, never stored; a password set in Settings uses scrypt | No (false positive) |
| CodeQL: password hash, `src/db/crypto.ts:41` | Legacy credential key derived from `SESSION_SECRET`, unchanged from production today; set `DATA_ENCRYPTION_KEY` and rotate later | No |
| CodeQL: 2 alerts in `scripts/test-rules.ts` | Test code, never deployed | No |
| Dependabot: 17 alerts on the default branch | In today's production dependencies; this release's lockfile has 0 (`npm audit`), and CI now blocks high or critical | No (resolved by deploying) |
| Database TLS not certificate-verified | Same as production today | No |
| Confidential material in git history | Already in production's repository; needs your approval of a procedure | No |

## Checks

- `npm audit --omit=dev`: 0 vulnerabilities.
- `npm run typecheck`: clean.
- `npm run test:rules`: 1314 passed, 0 failed.
- `npm run test:db`: 502 passed, 0 failed.
- `npm run build`: clean.
- Release rehearsals from Phase 00, Sprint 01 and Sprint 02 synthetic
  databases: PRESERVED.
- Data protection end to end: passed, including recovery from the off-site
  copy alone and from the vault alone.

## Rollback

| If | Then |
|---|---|
| The build fails, or anything fails before the migration | Nothing changed; the old deployment keeps serving. Fix and redeploy. |
| The migration ran, but the new code misbehaves | The schema changes are additive, so redeploy the previous commit in Railway. Data recorded since is kept. |
| The check after the migration flags something | The board stays frozen; review Settings → Data protection. Restore the pinned backup into a new database (DATA_PROTECTION.md → Recovery) only with the owner's authorization. |
