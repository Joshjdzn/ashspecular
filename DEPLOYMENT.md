# Deploying Specular HQ

How a release reaches production without losing or changing anything that's
already there. Read this before pushing anything that adds a migration.
Rolling back is in [ROLLBACK_RUNBOOK.md](ROLLBACK_RUNBOOK.md).


> **Standing policy (CLAUDE.md → "Release and data protection policy").**
> Requested updates deploy by merging into `claude/sharp-goldberg-8n2fxx`
> once CI's gates pass. A deploy with pending migrations migrates production
> itself, through the guarded migration (AUTO_RELEASE, on by default in
> production). It drains other writers, takes a pinned and checked backup,
> rehearses on a temporary copy, checks exactly before and after, and stops
> with nothing changed on any failure. The manual gate and release steps
> below stay available as the fallback (`AUTO_RELEASE=off`).

## What Railway does, and doesn't

- Railway deploys the configured branch **as soon as it's pushed**. It does
  **not** wait for CI, tests or a review. Pushing to that branch is deploying.
- It builds with `npm run build` and starts `npm start` (`railway.json`),
  restarting on failure.
- A start **never migrates a protected database** (production or staging by
  environment, a remote host, or a database marked production/staging with
  `npm run ops -- mark`). If migrations are pending it **refuses to start**.
  `MIGRATE_ON_START` no longer overrides that (Sprint 02): a protected database
  is migrated only by `npm run ops -- release` with a fresh gate manifest.
  Railway's health check is `/readyz` (`railway.json`), which answers ok only
  once the database is reachable and the schema matches the code, so a new
  version that isn't ready never replaces the one that's serving: the deploy
  fails instead. Local and test databases migrate by themselves. The
  environment is `APP_ENV`, else Railway's environment name, else `NODE_ENV`
  (`src/db/release.ts`).
- Migrations need PostgreSQL 13 or newer (`gen_random_uuid()` is built in from 13).

So: **migrations are applied deliberately, before the code that needs them
is pushed**, and only after the same migrations have been rehearsed on a
restored copy and shown to preserve everything.

## Every release with a migration: gate, release, mark

From a machine with the repository at the release commit (committed: the
manifest names the commit), Node 22, and PostgreSQL client tools
(`pg_dump`/`pg_restore` of the server's major version or newer). Use the
production `DATABASE_URL` from Railway (its public TCP proxy URL), never
pasted into chat, code or a file in the repository.

```bash
npm ci && npm run build
export DATABASE_URL='<production URL>'  ALLOW_REMOTE_DATABASE=1  CONFIRM_PRODUCTION='<database name>'
export DATABASE_SSL=verify  DATABASE_CA_CERT='<the provider CA, if it has one>'   # see "Database TLS" below
export BACKUP_ENCRYPTION_KEY='<32 bytes, kept in your password manager>'  OPERATOR='<your name>'

# 1. Where it stands: applied, pending, drift (a changed applied file), unknown.
npm run migrate:status

# 2. A backup outside the repository, with an inventory of every table.
npm run ops -- backup --dir ~/specular-backups --label pre-<release> --pin

# 3. The gate: restore the backup into a NEW, empty database, migrate THAT copy,
#    and check it against the backup's inventory and the approved changes.
#    Writes a manifest (identity of production, pending migrations + checksums,
#    commit, backup sha, result). Valid for 24 hours.
npm run ops -- gate ~/specular-backups/<file>.meta.json --target '<URL of a new empty database>' \
  --expect release/expected-sprint01-to-sprint03.json --out ~/specular-backups/manifest.json
#    Only "READY" continues.

# 4. The release: checks the manifest matches this database, these migrations
#    and this commit, migrates, checks preservation again, and records the run.
npm run ops -- release --manifest ~/specular-backups/manifest.json --expect release/expected-sprint01-to-sprint03.json
#    Only "PRESERVED" counts.

# 5. Once (if not done before): mark the database, so no start ever migrates it.
npm run ops -- mark --role production

# 6. Now push the release commit to the deploy branch. The start finds the schema current.
```

Use `release/expected-phase00-to-sprint03.json` instead if production is
still on the Phase 00 baseline (migrations 001–063). Each file lists the only
changes to existing rows the release is approved to make, with the reason.

Then check: `/readyz` says ok, sign in, open the pages the release touched,
the Automation Centre shows the jobs running, and Integrations → System health
shows the release and no new data-quality problems.

**Why this order works:** every migration only adds (new tables, new
columns with defaults, new indexes), so the version still running keeps
working on the migrated schema until the new one replaces it.

## Database TLS

`DATABASE_SSL` chooses: `verify` (encrypted, certificate checked; give the
provider's CA in `DATABASE_CA_CERT` when it isn't publicly trusted), `no-verify`
(encrypted, certificate not checked), `off`, or unset (the earlier behaviour:
encrypted without verification on hosted databases). Prefer `verify`.
`no-verify` still encrypts, but anyone able to intercept the connection could
impersonate the database; on Railway's private network (`*.railway.internal`)
that exposure is limited to Railway's own network, on its public TCP proxy it
isn't. Setting `no-verify` in production is a security decision for the owner
to approve explicitly; the board's System health page shows which mode is in
use. This sprint changes nothing in production's TLS setting.

## The Sprint 02 release (one time)

Migrations **074–084**. In addition to the steps above:

1. **Accounts' channel lists**: an empty list used to mean "all channels"; it
   becomes an explicit "all" (NULL) so it keeps meaning the same, now that an
   empty list means none (approved in `release/expected-sprint01-to-sprint03.json`).
2. **Two-step sign-in** is optional per person. The studio password keeps
   working (through the owner's code, once the owner turns it on) until the
   owner retires it in Settings → Security. Emergency: `npm run owner --
   legacy-login on` and `-- mfa-off` from a shell with the database. The
   encryption key and stored API keys are not touched.
3. **Automation rules** start off; the new `automation-rules` job does nothing
   until a rule is turned on. The assistant needs the Claude key already set;
   `ASSISTANT_MODEL` and `ASSISTANT_DAILY_CAP` are optional.
4. **No real invitations, payments or messages** are sent by anything added
   here. Invoices record payments made elsewhere.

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
   recovery, and the studio password signs in as the owner until it's retired.
3. **Don't invite anyone yet.** Before a second person gets an account,
   confirm in production (with a test account you then deactivate) that an
   editor sees only My assignments and is refused elsewhere.
4. **Choose `DATABASE_SSL`** (see "Database TLS" above; the log warns while
   it's unset, and behaviour doesn't change). `TRUST_PROXY` needs no setting on Railway.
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

The board now backs itself up: nightly, off-site weekly, a restore test every
week, and a checked backup before every deploy starts. See DATA_PROTECTION.md
for what runs, the one-time setup (encryption key, volume, off-site bucket) and
recovery. What follows applies to backups taken by hand with `npm run ops`.

- **Never** in the repository (the tools refuse a directory inside it) or in
  a review archive. Settings → Data protection shows the catalog and history,
  never contents; its only download is the encrypted file, for backups.manage
  holders, audited.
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
