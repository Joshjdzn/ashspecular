# Release readiness: Specular HQ Sprint 03 to production

**Status: ready to release once two things happen. You run the production
rehearsal (step 3) and it reports READY. Then you authorize the deploy
(step 5).** Nothing on the production branch or the production database has
changed yet.

Production today runs the Phase 00 baseline (migrations 001–063). This release
takes it to Sprint 03 (migrations 064–098). The migrations are additive, apart
from six foreign keys that change to RESTRICT, and no rows change.

## 1. One-time Backblaze B2 setup (about 10 minutes)

You need a Backblaze account; B2's free allowance covers a database this size
many times over.

1. **Create the bucket.** In Backblaze, go to **B2 Cloud Storage → Buckets →
   Create a Bucket**.
   - Bucket name: something unique, for example `specular-hq-backups-<random>`.
   - Files in bucket: **Private**.
   - Default encryption: **Enable** (SSE-B2). This adds a second layer; the
     board already encrypts everything before upload.
   - Object Lock: **Disable**. The board's retention deletes old copies, and
     Object Lock would refuse those deletes.
   - Note the **Endpoint** shown on the bucket, for example
     `s3.us-west-004.backblazeb2.com`.
2. **Keep only the last version.** On the bucket, open **Lifecycle Settings**
   and choose **Keep only the last version of the file**. B2 keeps hidden old
   versions otherwise, so storage would grow without limit.
3. **Create an application key.** Go to **Application Keys → Add a New
   Application Key**.
   - Name: `specular-hq-backups`.
   - Allow access to bucket(s): **only the bucket above**.
   - Type of access: **Read and Write**.
   - Leave "Allow List All Bucket Names" unticked, and leave the file name
     prefix and duration empty.
   - Copy the **keyID** and **applicationKey**. Backblaze shows the
     applicationKey only once.
4. **Generate the backup encryption key** on your computer:
   `openssl rand -hex 32`. Save it in your password manager, **outside
   Railway**. Without it no backup can be opened, including the off-site
   copies.
5. **Add the variables in Railway.** Open the board's service → **Variables**,
   and add:

   | Variable | Value |
   |---|---|
   | `BACKUP_ENCRYPTION_KEY` | the 64-character key from step 4 |
   | `BACKUP_S3_ENDPOINT` | `https://` + the bucket's endpoint, for example `https://s3.us-west-004.backblazeb2.com` |
   | `BACKUP_S3_BUCKET` | the bucket name |
   | `BACKUP_S3_ACCESS_KEY_ID` | the keyID |
   | `BACKUP_S3_SECRET_ACCESS_KEY` | the applicationKey |

   You don't need `BACKUP_S3_REGION`; it's read from a Backblaze endpoint.
   `BACKUP_S3_PREFIX` defaults to `specular-hq/`. Railway redeploys the
   current (Phase 00) board when variables change. That's harmless: the old
   code ignores these variables.
6. **Add a volume to the board's service.** Go to **Settings → Volumes → Add
   Volume**, mount path `/data`, 5 GB. Local backups then survive redeploys;
   without a volume the off-site copy is the only lasting one.
7. **Turn on Railway's own backups** on the **Postgres** service (its
   **Backups** tab): daily, weekly and monthly, where your plan offers them.
   These are a second, independent copy.

After the release, open **Settings → Data protection** and press **Test
off-site storage**. It uploads a small encrypted object, lists it, reads it
back, decrypts it and deletes it, then tells you in plain words whether each
step worked.

## 2. Release variables (set with the B2 variables)

| Variable | Value | Why |
|---|---|---|
| `AUTO_RELEASE` | `on` | The deploy migrates production itself. It first takes a pinned, checked backup, then rehearses the migration on a temporary copy, and checks exactly before and after. Any failure before the migration leaves production unchanged, and Railway keeps the old deploy. |
| `DEPLOY_BACKUP` | leave unset (means `required`) | A deploy whose backup fails doesn't start. |
| `DATABASE_SSL` | leave unset unless the rehearsal says `verify` works | Unset keeps today's behaviour: TLS to Railway's Postgres, not certificate-verified. |

Leave everything else as it is. `DATA_PROTECTION` is on by itself in
production.

## 3. Rehearse against a real copy of production (on your computer)

This takes a **read-only** copy of production and restores it into a new
database on your computer. It then migrates that copy with the release code and
checks:

- every record, identifier and relationship;
- sign-in;
- stored integration credentials;
- every page.

Production is never written to. Railway passes the credentials straight to the
script, so nothing goes through a chat.

You need Node 22, a local PostgreSQL (with `pg_dump` and `pg_restore` of
production's major version or newer), and the Railway CLI, signed in.

```bash
git clone https://github.com/Joshjdzn/ashspecular.git && cd ashspecular
git checkout claude/sprint-03-review-1798864283
npm ci
railway link                      # choose the Specular project and the production environment
railway run --service "<board service name>" npm run rehearse:production
```

- If your Postgres service isn't named "Postgres", add
  `RAILWAY_POSTGRES_SERVICE="<its name>"` before `npm run`.
- If your local Postgres isn't `postgres@localhost`, set `LOCAL_DATABASE_URL`.

The script ends with **READY** or **NOT READY** and writes
`~/specular-rehearsal/rehearsal-<time>.md`. That report holds counts and
pass/fail only, so **paste it back here**. The encrypted dump next to it is a
verified production backup from before the release; keep it until the release
is settled. The local copy of production is dropped automatically.

It was checked here against a synthetic Phase 00 database:

- it passed all 10 checks;
- it failed as it should with the wrong keys or the wrong password;
- it refused to run without `BACKUP_ENCRYPTION_KEY`;
- it left the source unchanged.

## 4. What the deploy does (no action from you)

1. Railway builds the new code. `nixpacks.toml` adds PostgreSQL 17's client
   tools; `postgresql_17` is confirmed in the package set Railway uses for
   Node 22.
2. The new deployment starts, but doesn't serve yet. It takes the lock, sets the
   freeze, takes a pinned backup and checks it. It restores that backup into a
   temporary database, migrates the copy and checks it. Then it checks the live
   database still equals the backup, migrates, checks every record again, lifts
   the freeze, and copies the backup to B2.
3. The health check (`/readyz`, up to 15 minutes) passes, and Railway switches
   traffic over and stops the old deployment.

This was verified here on a synthetic Phase 00 database started in production
mode: 35 migrations applied, the result was "preserved", a pinned, verified
backup was taken, the freeze was lifted, and `/readyz` returned 200.

**One thing to know about the first release:** the old Phase 00 deployment
keeps running until the new one is healthy, and it doesn't know the freeze.

- **If it records something before the migration starts:** the check "live
  still equals the backup" notices. The release is refused, nothing changes,
  and you simply redeploy.
- **If it records something during the migration itself:** the final check can
  flag those new rows. The board then stays frozen, with the data intact, until
  it's reviewed.

So **deploy at a quiet time**: between :15 and :55 past the hour (the hourly
YouTube read runs at :07), not near 3:20 ET, and when nobody is posting in the
intake channels. From the next release on, both deployments honour the freeze
and this caveat goes away.

## 5. Your authorization

With a READY rehearsal report and the variables in place, say **"Deploy
Sprint 03 to production"**. I will then:

1. bring PR #9 up to date, check CI is green, and merge it into
   `claude/sharp-goldberg-8n2fxx`;
2. watch the deploy through Railway's health check;
3. give you the checks below to confirm.

## 6. After the deploy (about 5 minutes)

1. Sign in as usual.
2. **Settings → Data protection**. You should see:
   - Migrations **current**, last: preserved;
   - a **Before migration** backup, pinned, with checked, verified and copied
     marks.
3. Press **Test off-site storage**, then **Back up now**, then **Run a restore
   test**. All three should report ok.
4. Open **Integrations** and confirm that YouTube, the Discord bot and the API
   keys show as connected.
5. Optional hardening, when convenient:
   - `railway run npm run ops -- mark --role production`, which marks the
     database so no ordinary start can ever migrate it;
   - later, set `DATA_ENCRYPTION_KEY` and run
     `railway run npm run keys -- rotate --apply`. Stored credentials then move
     off the key derived from `SESSION_SECRET`.

## Rollback

| If | Then |
|---|---|
| The build fails, or anything fails before the migration | Nothing changed; the old deployment keeps serving. Fix and redeploy. |
| The migration ran, but the new code misbehaves | The schema changes are additive, so redeploy the previous commit (Railway → Deployments → Redeploy). Data recorded since is kept. |
| The preservation check after the migration flags something | The board stays frozen. Review the problems on Data protection. If data was really lost, restore the pinned backup into a new database (DATA_PROTECTION.md → Recovery) and bring across anything recorded since with `npm run ops -- since`. |

## Security review for this release

| Item | Finding | Blocks the release? |
|---|---|---|
| CodeQL: password hash with insufficient effort, `src/db/accounts.ts:20` | Hashes random 32-byte session and reset tokens, not passwords; SHA-256 is right for high-entropy tokens. | No (false positive) |
| CodeQL: same, `src/web/auth.ts:68` | HMAC of the sign-in password, used only for a constant-time comparison in memory; never stored. A password set in Settings uses scrypt. | No (false positive) |
| CodeQL: same, `src/db/crypto.ts:41` | The legacy key for stored credentials is derived from `SESSION_SECRET` (high entropy). It falls back to the dashboard password only if no secret is set. It's unchanged from production today, and the fix is configuration: `DATA_ENCRYPTION_KEY` plus a rotation (step 6.5). | No (recommended after release) |
| CodeQL: 2 alerts in `scripts/test-rules.ts` | Test code, never deployed. | No |
| Dependabot: 17 alerts on the default branch | They're in today's production dependencies. This release's lockfile has `npm audit`: **0 vulnerabilities**, so deploying fixes them. | No (the release resolves them) |
| Database TLS not certificate-verified | Same as production today. The rehearsal reports whether `verify` would work. | No |
| Confidential material in git history (real eval cases, screenshots in `docs/`) | Already in production's repository; deploying doesn't change its exposure. It needs your approval of a procedure. | No (after release) |

No unresolved critical or high-risk defect in the code being deployed.

## Checks on this release's code

- `npm run typecheck`: clean.
- `npm run test:rules`: 1313 passed, 0 failed.
- `npm run test:db`: 497 passed, 0 failed (fresh database).
- `npm run build`: clean.
- `npm audit`: 0 vulnerabilities.
- Release rehearsals from Phase 00, Sprint 01 and Sprint 02 synthetic
  databases: PRESERVED.
- Data protection end to end: passed, including recovery from the off-site copy
  alone.
