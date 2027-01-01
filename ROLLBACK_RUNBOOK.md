# Rolling back Specular HQ

What to do when a release goes wrong, from the least drastic step to the
most. Deploying is in [DEPLOYMENT.md](DEPLOYMENT.md). Nothing here deletes
data; a restore always goes into a **new** database first.

## 1. The new version won't start

Railway's health check (`/readyz`) keeps the previous version serving, so
the board stays up. Read the deploy log:

- `migration(s) are pending … this production start doesn't apply them` —
  the migrations weren't run first. Follow DEPLOYMENT.md steps 1–5, then
  redeploy. Don't set `MIGRATE_ON_START=true` to get past it without the
  backup.
- `checksum drift` / `unknown migration` — an applied migration file was
  edited, or the database is newer than the code. **Don't edit the database
  to match.** Redeploy the commit that matches what's applied
  (`npm run migrate:status` lists the names). If an applied file really was
  edited, put its original text back (from git history) rather than changing
  `schema_migrations`.
- `database unreachable` — check `DATABASE_URL`, `DATABASE_SSL`
  (the mode in use; see DEPLOYMENT.md "Database TLS"), and the database service itself.

## 2. It started, but something's wrong — go back to the previous code

In Railway: Deployments → the last good deployment → **Redeploy**. Or revert
the commit on the deploy branch and push (with a merge commit, never a
rewrite of history).

This is safe after a Sprint 01 migration: every migration only adds tables,
columns and indexes, and the earlier code ignores what it doesn't know. The
new tables keep what they recorded (accounts, audit history, matches) for
when you deploy forward again. Specifically, going back to the code before
Sprint 01:

- You sign in with the studio password as before. Individual accounts stop
  working until you deploy forward (their data stays).
- The posting check goes back to the old matching (it can again mark a video
  posted by title alone), and jobs go back to running on every instance.
- Stored API keys still open: the sealed format is unchanged unless you ran
  `npm run keys -- rotate --apply`. **If you did,** the old code can't read
  them: either deploy forward again, or re-enter the keys in Settings.
- Finance entries voided (instead of deleted) by the new code stay in
  `fin_voided`; the old code doesn't show them. Deploy forward to restore one.

## 3. Data was changed wrongly

- **One change:** Audit history (`/audit`) shows who changed what, with
  before and after. Undo there reverses publication matches and finance
  voids (each undo is itself audited). Other changes (record moves, pauses,
  status) are recorded with their before-values, so they can be put back by
  hand from the audit entry; moves also keep their own Undo on the calendar.
- **A publication match:** Publications → the match → Undo. The video goes
  back to unposted and the upload back to unmatched; nothing is deleted.
- **A finance entry deleted:** it was voided, not erased. Audit history →
  the void → Undo restores it, with its splits and attachments.

## 4. Data was lost or damaged — restore

Only when the steps above can't fix it, and only from a **verified** backup
(one that was rehearsed: restored elsewhere and compared).

```bash
# With the production URL in DATABASE_URL, CONFIRM_PRODUCTION, ALLOW_REMOTE_DATABASE=1,
# DATABASE_SSL and BACKUP_ENCRYPTION_KEY set as in DEPLOYMENT.md:

# a. Keep what's there now, however damaged: it may hold work done since the backup.
npm run ops -- backup --dir ~/specular-backups --label before-restore --pin

# b. Restore the good backup into a NEW, empty database (never over production).
npm run ops -- restore ~/specular-backups/<good>.meta.json --target '<URL of a new empty database>'

# c. Check it: the restore compares every table with the backup's inventory.
#    Open the board against it locally (DATABASE_URL=<new> npm run web) and look.
```

Then switch over: point the Railway service's `DATABASE_URL` at the
restored database (a new Railway Postgres service), redeploy, and check.
Keep the old database until you're sure: work done between the backup and
the restore is in it (and in backup *a*), and can be copied across by hand.

The tools refuse to restore into a database that isn't empty or that is the
one `DATABASE_URL` points at, so a restore can't overwrite production by
mistake.

## 5. Locked out

While the studio password is on, it signs in as the owner (through the
owner's authenticator code if two-step sign-in is on). If the owner has
retired it, or lost their phone and recovery codes, from a shell with the
database: `npm run owner -- legacy-login on` lets the studio password sign in
again, and `npm run owner -- mfa-off` removes the owner's authenticator (set
it up again on Your account). Neither touches stored keys or data.

If the studio password itself is lost:
`DASHBOARD_PASSWORD_RESET=true` with a new `DASHBOARD_PASSWORD` on Railway,
redeploy, sign in, remove the reset flag. From a shell with the database:
`npm run owner -- unlock` clears a lock, `npm run owner -- reset-link` makes
a one-time reset link for the owner account.

## 6. Sprint 02 features

Everything added in Sprint 02 is additive: rolling the code back to Sprint 01
leaves the new tables in place and unused (the Sprint 01 code ignores them),
so no data is lost and a later redeploy of Sprint 02 picks up where it was.
Don't drop the tables to "clean up". An automation rule misbehaving: turn it
off on Automation → Rules, or pause the `automation-rules` job in the
Automation Centre.

## 7. The Ecosystem Bridge

If it was ever enabled and misbehaves: unset `ECOSYSTEM_BRIDGE_LIVE` (the
kill switch; nothing is sent or accepted from the next request on), then
Settings → Ecosystem Bridge → Disconnect, which revokes the credential.
Availability windows it sent can be removed on Team & workload.

## After any rollback

Write down what happened, what was rolled back, and which backups were
made, and keep the pre-migration and before-restore backups until the next
verified backup exists.
