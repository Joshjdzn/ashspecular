# Deploying Specular HQ

How a release reaches production without losing or changing anything that's
already there. Read this before pushing anything that adds a migration.
Rolling back is in [ROLLBACK_RUNBOOK.md](ROLLBACK_RUNBOOK.md).

## What Railway does, and doesn't

- Railway deploys the configured branch **as soon as it's pushed**. It does
  **not** wait for CI, tests or a review. Pushing to that branch is deploying.
- It builds with `npm run build` and starts `npm start` (`railway.json`),
  restarting on failure.
- A production start **checks** the schema and, if migrations are pending,
  **refuses to start** unless `MIGRATE_ON_START=true`. Railway's health check
  is `/readyz` (`railway.json`), which answers ok only once the database is
  reachable and the schema matches the code, so a new version that isn't
  ready never replaces the one that's serving: the deploy fails instead. Local and test starts migrate by
  themselves. The environment is `APP_ENV`, else Railway's environment name,
  else `NODE_ENV` (`src/db/release.ts`).

So: **migrations are applied deliberately, before the code that needs them
is pushed**, after a backup that has been verified by restoring it.

## Every release with a migration

Do these from a machine with the repository at the release commit, Node 22,
and PostgreSQL client tools (`pg_dump`/`pg_restore` of the server's major
version or newer; `PG_DUMP`/`PG_RESTORE` if they aren't on the PATH). Use the
production `DATABASE_URL` from Railway (its public TCP proxy URL), never
pasted into chat, code or a file in the repository.

```bash
npm ci && npm run build
export DATABASE_URL='<production URL>'  ALLOW_REMOTE_DATABASE=1  CONFIRM_PRODUCTION='<database name>'
export DATABASE_SSL=no-verify          # Railway's proxy uses a self-signed certificate
export BACKUP_ENCRYPTION_KEY='<32 bytes, kept in your password manager>'  OPERATOR='<your name>'

# 1. Where it stands: applied, pending, drift (a changed applied file), unknown.
npm run migrate:status

# 2. A backup outside the repository, and an inventory of every table.
npm run ops -- backup --dir ~/specular-backups --label pre-<release> --pin

# 3. Verify it by restoring it into a NEW, empty database and comparing.
#    (Create one first: a local Postgres, or a temporary Railway database.)
npm run ops -- rehearse ~/specular-backups/<file>.meta.json --target '<URL of the new empty database>'
#    Only "VERIFIED" counts. A file that exists, or passes its checksum, is not verified.

# 4. What would run, then run it (one migrator at a time: an advisory lock).
npm run migrate:dry
npm run migrate

# 5. Nothing lost: compare with the inventory the backup took.
npm run ops -- check --before ~/specular-backups/<file>.inventory.json

# 6. Now push the release commit to the deploy branch. The start finds the schema current.
```

Then check: `/readyz` says ok, sign in, open the pages the release touched,
and the Automation Centre shows the jobs running.

**Why this order works:** every migration only adds (new tables, new
columns with defaults, new indexes), so the version still running keeps
working on the migrated schema until the new one replaces it.

The alternative — set `MIGRATE_ON_START=true` for one deploy, after steps 1–3
— applies them as the new version starts. It's simpler, but a failure then
happens mid-deploy; prefer the steps above. Remove the variable afterwards.

## The first Sprint 01 release (one time)

Production has been migrating itself on every start until now. Sprint 01
adds migrations **064–073** and changes that behaviour. In addition to the
steps above:

1. **Don't change `SESSION_SECRET`** (or `DASHBOARD_PASSWORD` if
   `SESSION_SECRET` was never set). Stored API keys, the Google client and
   YouTube Analytics access are sealed with a key derived from it; the new
   code reads them the same way. `npm run keys -- status` (read only) shows
   every sealed value's format and whether it can be read; all must read
   before and after.
2. **The owner account** is created the first time you sign in with the
   studio password after the deploy. Nothing else changes for you. Check
   Settings → Security & accounts; `npm run owner -- status` from a shell
   shows it too. `npm run owner -- reset-link` and `-- unlock` exist for
   recovery, and the studio password always signs in as the owner.
3. **Don't invite anyone yet.** Before a second person gets an account,
   confirm in production (with a test account you then deactivate) that an
   editor sees only My assignments and is refused elsewhere.
4. **Set `DATABASE_SSL=no-verify`** on Railway (the log warns until you do;
   behaviour doesn't change). `TRUST_PROXY` needs no setting on Railway.
5. **Later, optional:** move sealed values to their own key. After a fresh
   verified backup: `npm run keys -- generate`, put the value in Railway as
   `DATA_ENCRYPTION_KEY` (and keep it in your password manager), redeploy,
   then `npm run keys -- rotate` (dry run) and `npm run keys -- rotate
   --apply`. It refuses if any value can't be read, and changes nothing then.
   From then on `SESSION_SECRET` can be rotated without losing them.
6. **The Ecosystem Bridge stays off.** Leave `ECOSYSTEM_BRIDGE_LIVE` unset.
   No connection exists; enabling one needs the other application's side,
   which isn't built.

## Variables used only by the command-line tools

Not read by the board or the bot, so they aren't in `.env.example`; set them
in your shell when running `npm run ops` / `keys` / `owner` / `migrate`:

| Variable | For |
|---|---|
| `BACKUP_ENCRYPTION_KEY` | encrypts backups (AES-256-GCM); the metadata names it only by fingerprint. Without it a backup is written unencrypted — keep it somewhere private. |
| `OPERATOR` | your name in the backup log and the audit trail |
| `PG_DUMP`, `PG_RESTORE` | paths to the PostgreSQL client tools if not on the PATH |
| `CONFIRM_PRODUCTION` | must equal the production database's name for any command that writes to it |
| `ALLOW_REMOTE_DATABASE` | `1` to let a command touch a database that isn't on this machine |

## Backups: where they live

- **Never** in the repository (the tools refuse a directory inside it) or in
  a review archive, and never served by the board: Settings → Data & recovery
  shows only the log of runs (when, label, verified or not), not files.
- Keep at least the last pre-migration backup (`--pin`) and the newest
  verified one. `npm run ops -- prune --dir <dir> --keep-days 14 --keep-min 3`
  never removes either.
- Railway's own database backups, if your plan has them, are a second copy,
  not a replacement: they can't be rehearsed the same way.

## Secrets

- In Railway variables or your password manager only. Never in code, commits,
  chat, screenshots or review archives.
- The Google OAuth client secret is entered in Settings (sealed in the
  database), not in Railway.
- Changing `SESSION_SECRET` signs everyone out and — until the values are
  moved to `DATA_ENCRYPTION_KEY` — makes sealed values unreadable unless
  `LEGACY_KEY_SECRET` is set to the old value first.
