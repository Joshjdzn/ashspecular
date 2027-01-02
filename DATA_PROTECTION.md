# Data protection and business continuity

> **Standing policy:** every update the owner requests ships through the
> gates in CLAUDE.md → "Release and data protection policy", and deploys
> itself only when they all pass. Nothing here needs a person to remember it.

Specular HQ backs itself up, checks its backups, copies them off Railway,
proves they restore, and protects every deploy and migration. You don't need
to take a backup by hand before a routine deploy. This page covers what runs,
what you set up once, and how to recover.

Code: `src/ops/protection.ts` (the rules and jobs), `src/ops/backup.ts` (the
dump, encryption and restore core shared with `npm run ops`), `src/ops/s3.ts`
(the off-site client), `src/jobs/protection.ts` (the schedule), and
`src/web/routes/operations.ts` + `pages/operations.ts` (Settings → Data protection).

## What runs by itself

| When | What | Where the result shows |
|---|---|---|
| Every night at 3:20 ET | **Backup** of the whole database, from one consistent snapshot. The first backup in a month is *monthly*, the first in an ISO week is *weekly*, and the rest are *daily*. Each backup is checked: the checksum matches and the archive reads back. | Backups table, history, Inbox if it fails |
| Weekly, monthly and pre-migration backups, plus any backup when the last off-site copy is over 7 days old | **Off-site copy** to S3-compatible storage. The dump, its metadata and its inventory are all encrypted, so nothing leaves in plain text. Each upload's size is read back. | "Off-site" column |
| Sundays at 4:40 ET | **Restore test**. The newest checked backup is restored into a temporary database on the same server and compared table by table, identifier by identifier and row by row with its inventory. When there's an off-site copy, that copy is downloaded and used, which proves that recovery from outside Railway works. The temporary database is then dropped. | "Restore test" column |
| Every new deploy, before it serves | **Pre-deploy backup**, checked. If it fails, the deploy doesn't start and Railway keeps the previous one (`DEPLOY_BACKUP=required`, the default). | Deploy safety |
| A deploy with pending migrations, when `AUTO_RELEASE=on` | **Guarded migration** (below). | Migrations, history |
| After each nightly backup | **Retention** (below). | History |

These run in production and staging, on a database marked production or
staging, or anywhere with `DATA_PROTECTION=on`. They use the job runner
(lease, fencing, and they skip during the release freeze). They also share one
Postgres advisory lock, so a backup, a restore test, a guarded migration and an
`npm run ops -- release` never overlap.

## Keeping every record

A backup is a `pg_dump` of the whole database: companies, channels, people and
contractors, accounts, roles and permissions, the production pipeline and every
assignment, scripts, voiceovers, editing and publishing records, deadlines,
finance, invoices and payments, analytics, contracts and personnel records,
documents, the audit trail, automation rules and integration settings.
Identifiers, relationships, timestamps and amounts are kept exactly. An
inventory is saved alongside it, holding row counts, a hash of every row by
primary key, identifier checks, and attachment and sealed-value checks. Every
restore is compared against that inventory before it counts as verified.

Backups are never shown on a page or written to a log. The catalog, the history
and the logs record names, sizes, checksums, counts and outcomes. Error text has
database URLs removed.

## The guarded migration (`AUTO_RELEASE=on`)

When a deploy finds pending migrations on a protected database, it runs these
steps:

1. Takes the data-protection lock and re-reads what's pending. If another
   instance already migrated, it stops there.
2. Looks up the approved transformations for exactly this step in
   `release/expected.json`, from the last applied migration to the code's last
   migration. If there's no entry, it refuses. Add and review an entry with
   every migration, as you would code.
3. Freezes the board and waits up to 10 minutes for running jobs to finish.
4. Takes a **pinned** pre-migration backup and checks it. The backup must come
   from this database (identity) with this migration history, so a copy or a
   synthetic backup can't authorize a migration.
5. Restores that backup into a temporary database and compares it exactly.
   Migrates the copy with the new code and checks it against the approved
   transformations and the pending migrations' checksums. Then drops the
   temporary database.
6. Checks the live database is still exactly the backup.
7. Migrates, checks every earlier row again, records the run in `release_runs`,
   writes a sealed manifest beside the backup, and lifts the freeze. It then
   copies the backup off-site.

If anything fails before step 7, nothing has changed: the freeze is lifted, the
deploy stops, and Railway keeps the previous deploy. If the check after the
migration finds a problem, the board **stays frozen**, the deploy stops, and
the owner decides. The pinned backup from step 4 is the way back.

The guarded migration is **on by default in production and staging**
(`AUTO_RELEASE=off` turns it off there). An older deployment that doesn't
know the freeze (Phase 00) is handled at the database level. For the
duration of the migration, new sessions from any other process are read
only, and existing ones are ended. This process's own connections are named
uniquely and opt out. Writes are allowed again right after the check, and at
the next start if a release ever stopped part-way. In a test with a second
process writing every 200 ms:
- 24 writes were refused during a window of about 5 seconds;
- all 287 accepted writes were kept;
- the migration ended "preserved".

## Retention

The defaults below can be changed on the page, within bounds:

- 7 daily, 5 weekly, 12 monthly, 10 pre-deploy and 10 manual backups.
- A 20 GB limit for local storage.
- 8 weekly and 12 monthly off-site copies.

Some backups are never removed:

- every pinned backup (pre-migration backups are pinned, and can't be unpinned
  for 90 days);
- the newest verified backup, however old;
- the newest checked backup;
- the newest three backups.

Over the storage limit, the oldest unprotected backups go first. If that isn't
enough, the page says it is still over the limit, and protected backups stay.
Removed files are moved to `.pruned/` and deleted 7 days later. Off-site copies
follow their own counts and keep the newest verified copy.

## Setting it up (once)

You need these things. The board can't do them for you, because they're
settings in Railway or with a storage provider.

1. **Encryption needs nothing.** Without `BACKUP_ENCRYPTION_KEY`, backups are
   encrypted with a key derived from `DATA_ENCRYPTION_KEY`, or else
   `SESSION_SECRET`, both already in Railway. **Keep that secret in a
   password manager outside Railway too**: it opens the backups. Setting
   `BACKUP_ENCRYPTION_KEY` (`openssl rand -hex 32`) gives backups a key of
   their own.
2. **Persistence needs nothing either.** Every checked backup is also kept in
   `specular_backup_vault`, a separate database on the same Postgres server,
   in 8 MB parts with checksums. It survives redeploys, and restore tests,
   recovery copies and off-site uploads use it when the container's disk has
   been wiped. An optional volume at `/data` adds a file copy.
3. **Off-site storage** (`BACKUP_S3_*`): any S3-compatible bucket.
   Cloudflare R2 and Backblaze B2 both have free allowances that cover a
   database this size. Create a bucket for Specular HQ only, and a key limited
   to that bucket. **Backblaze B2 is the chosen provider:** the exact steps
   are in RELEASE_READINESS.md §1. Nothing is sent until these variables are
   set. Afterwards, **Test off-site storage** on the page (or `npm run ops --
   protect offsite-test`) proves upload, listing, download, decryption and
   deletion all work.
4. **Railway's own volume backups** on the Postgres service (Railway → the
   Postgres service → Backups: daily, weekly, monthly, where your plan offers
   them). They're a second, independent copy. Confirm them on the Data
   protection page, because the board can't read that setting.
5. `pg_dump`/`pg_restore` on the server: `nixpacks.toml` adds PostgreSQL 17's
   client tools to the build. The client must be the server's major version or
   newer.
6. The restore test and the guarded migration create temporary databases
   (`specular_restoretest_*`, `specular_releasetest_*`, dropped afterwards), so
   the database user needs `CREATEDB`. Railway's default `postgres` user has
   it. If yours doesn't, the restore test records the failure and alerts.

`railway.json` allows the healthcheck 15 minutes, so a start that takes a
backup, or runs a guarded migration, isn't cut off.

## Who can see and do what

- Settings → Data protection and every action on it need **`backups.manage`**.
  The owner has it. No role preset includes it, including administrator, so
  anyone else gets it only by an explicit grant (Security → the account). Each
  action asks for the password again after 15 minutes, and each is in the
  audit history.
- A download is the **encrypted** file only, and it's audited. Unencrypted
  backups can't be downloaded.
- No action restores over the live database.

## Failure notices

Whoever holds `backups.manage` sees these in the Inbox and at the top of the
page:

- no backup, or the last one is over 36 hours old, or it failed its check;
- a deploy blocked, or a guarded migration refused;
- no encryption key, or no off-site storage;
- the off-site copy is over 9 days old;
- no successful restore test in 5 weeks;
- local backups on temporary disk.

Nothing is posted to Discord.

## Recovery

Never restore over the live database.

1. On Data protection, pick the backup and choose **Restore into a new
   database**. If its local file is gone, the off-site copy is downloaded.
   The backup is restored into `specular_recovery_<time>` on the same server
   and compared with its inventory. The database's name appears in the
   history. From a laptop instead: `npm run ops -- restore <file.meta.json>
   --target <new empty database URL>` (a downloaded `.dump.enc` works with
   `BACKUP_ENCRYPTION_KEY` set).
2. Keep the work recorded after the backup: `npm run ops -- since
   <file.meta.json>` lists, per table, the records added, changed and removed
   since the backup (primary keys only).
3. Freeze the board (`npm run ops -- freeze on`). Bring those records across to
   the restored database, point `DATABASE_URL` at it in Railway, and redeploy.
   Lift the freeze when you've checked it, and keep the old database until
   you're sure.

Command-line equivalents: `npm run ops -- protect` (status),
`protect backup`, `protect restore-test`, `protect offsite-test`, and
`protect retention`.

## Independence from Ash HQ and Entertainment OS

Specular HQ's backups, keys and storage are its own. The Ecosystem Bridge can
offer Ash HQ one indicator, `out:backup.health`, and only to the owner's own
connection, only when granted, and only while the bridge is live. It carries
times and pass/fail (last backup, off-site copy, restore test, alert count),
never records, files or names. The shared backup standard for Ash HQ and
Entertainment OS wasn't available while this was built. Compare this page with
it and reconcile any differences.

## Verified

- `npm run test:rules` covers tiers, retention safety, the AWS SigV4
  known-answer test, alerts, permissions, and the `release/expected.json` index.
- `npm run test:db` covers:
  - the guarded migration applying, then refused with no entry, then refused
    when the backup fails (nothing changes either time, and the freeze is
    lifted);
  - the scheduled backup and its encrypted off-site copy, against a local
    store that checks every signature;
  - a wrong storage key being refused;
  - the restore test from the off-site copy;
  - the lock;
  - retention keeping the only verified backup and the pinned ones;
  - deploy blocking;
  - `since`;
  - dashboard access by role, and downloads;
  - Inbox notices and the bridge's payload.
- End to end, on the built app, with a local database marked production and a
  standalone store that checks signatures:
  - a start with a pending migration ran the guarded migration and copied its
    pinned backup off-site;
  - a manual backup and a restore test from the dashboard passed;
  - a new commit took a pre-deploy backup;
  - a failing backup stopped the start;
  - with every local file deleted, the off-site copy restored into a new,
    verified database;
  - `since` listed the record added after the backup;
  - the page at phone width scrolls only vertically.

This was verified on synthetic data only. **It says nothing yet about the
production database.** That needs the setup above and a first run against
production, under the Sprint 03 release procedure.
