# Working on this repository

Specular's Discord intake bot and its web board. Read [ARCHITECTURE.md](ARCHITECTURE.md)
before changing anything structural; it says where everything lives and why.
Features are described for the studio in [BOARD.md](BOARD.md).

## Before you write code

- Read the code you're about to change, and search for an existing
  implementation before adding one (`grep -rn` the concept, not just the name).
  There is usually a helper already: `esc`/`safeUrl` (web/html.ts),
  `localPath`/`refererPath`/`safeDate`/`formText`/`formId`/`toCsv` (web/http.ts), `inTransaction`
  (db/pool.ts), `modelFor`/`askClaude` (ai/claude.ts), `shell()` (web/shell.ts),
  `layout`/`pageHeader`/`rows` (web/page.ts), the date helpers in parse/derive.ts.
- Keep changes scoped to the task. Preserve existing behaviour and appearance
  unless the task is to change them.
- Don't add a library when the project already does the job (Fastify, pg, zod,
  node-cron, the Anthropic SDK). No client-side framework: pages are
  server-rendered template strings.

## Where things go

| Adding… | Put it in |
|---|---|
| A page | `src/web/pages/<area>.ts` (render) + `src/web/routes/<area>.ts` (`registerX(app)`, registered in `server.ts`) |
| A form action / endpoint | the area's `routes/` module; POST only for changes; redirect with `localPath()`/`refererPath()` |
| A database query | `src/db/<area>.ts`, parameterised; several writes that belong together in `inTransaction()` |
| A schema change | a new `src/db/migrations/NNN_name.sql` (next number), additive, safe on existing rows |
| A business rule | the area's logic module (`src/web/work.ts`, `src/finance/`, `src/ideas/`, `parse/derive.ts`…), not the route or the page |
| A setting with a range | one bounds table beside its getter (like `COMP_BOUNDS`), used by every form that sets it |
| An environment variable | read it in `config.ts` (or at call time if Settings can change it), and add it to `.env.example` |
| A Claude call | `askClaude()` with `modelFor("<feature>")` (add the feature to `FEATURE_MODELS`) |
| A background job | `src/jobs/`, started from `start.ts` (bot half) or `startWeb()` (board half); log failures |
| A test | `scripts/test-rules.ts` (`section(...)`, `t(label, got, want)`) |
| A shared UI piece | `src/web/page.ts`; styles in `src/web/styles.ts` under a comment naming the feature |

## Rules that keep it safe

- Everything outside the code — messages, titles, URLs, headers, query
  strings — goes into HTML through `esc()`. Links from outside go through
  `safeUrl()`/`safeHref()`. Values inside inline `<script>` go through
  `jsonForScript()`. CSV downloads go through `toCsv()` (it stops a typed cell
  from running as a spreadsheet formula).
- A GET only reads. Anything that starts, saves or deletes is a POST, even when
  the page does it by itself on opening (see recording mode in routes/mywork.ts).
- Every route is behind the session cookie (the global hook in `server.ts`).
  Don't add to the public list without a reason written beside it. The test
  `Every route is behind the sign-in` must keep passing.
- Read API keys and models when they're used (`process.env.X` at call time,
  `modelFor()`), never once at import: Settings changes them while running.
- Never put a value from the request into SQL text; use `$1` parameters. A table
  or column name chosen in code must come from a fixed list.
- A new table that stores a channel's name goes in `NAME_COLUMNS` in
  `src/db/channelsettings.ts` (a test reads the migrations and checks).
- Don't swallow errors in background work or writes: log them with the area in
  brackets (`console.error("[area] what failed:", err)`). Page-render fallbacks
  that show an empty section are fine.
- Validate input at the route: `safeDate` (never a bare `\d{4}-\d{2}-\d{2}` regex:
  2/31 and year 0 pass it), allow-lists, the bounds tables,
  `.slice()` on free text.

## Product conventions

- Every user-visible change gets an entry at the top of `RELEASES` in
  `src/web/changelog.ts` (What's new) and a note in BOARD.md.
- Dates shown to people are M/D/YYYY (`usDate`); times in the studio's zone
  (`ORG_TZ`, New York) with ET. The UI is dark and must work on a phone
  (16px gutters, no sideways scroll).
- Plain, short, second-person copy. Say what happened and what to do next.

## Before you commit

```bash
npm run typecheck     # strict, with noUnusedLocals/noUnusedParameters
npm run test:rules    # must stay at 0 failed
npm run test:db       # with DATABASE_URL to a local db named *_test: migrations, every page, the main actions
npm run build
```

For anything that changes a page, run the board (`npm run web` with a local
Postgres) and look at it, on a phone width too. Remove code your change made
dead; don't leave old versions beside new ones. Update ARCHITECTURE.md when
you change where things live.

Git: fetch and merge (never rebase) before pushing; commit in logical steps
with messages that say what changed and why.

## The quality standard for every feature (standing, from the owner)

Before calling any feature done, check it against each of these:
- **Production:** how does it connect to the videos, deliverables and
  schedule it touches? Reuse the authoritative record; never keep a second
  copy of a date, a status or an amount.
- **Financial integrity:** integer cents, auditable source records, void
  rather than delete.
- **Calendar:** does it show up where dates are shown?
- **Access:** a route rule, server-side checks, channel scope; what the AI
  may see follows the same rules.
- **Automation:** can a job, a default or a bulk action remove a manual step?
  Anything consequential still waits for approval.
- **Search and voice:** can it be found from search, and created or updated
  from a voice proposal?
- **Mobile:** works at 390 px, touch-sized controls, no sideways scroll.
- **Design:** existing tokens and components, purposeful motion,
  reduced-motion support.
- **Testing:** rules and database tests for the behaviour, not just the
  happy path.
- **Backups and release:** additive migrations with their
  `release/expected.json` step; shipped through the release policy below.
- **Honesty:** no placeholder data, no status that claims something works
  without evidence, no invented figures. Say plainly what's unavailable and
  why.

HQ4_AUDIT.md tracks what's done and what's next.

## Voice capture (standing rule, from the owner)

Across the whole board, a voice recording and its live transcription keep
going until the person presses stop themselves:
- no time limit and no automatic stop;
- when the browser pauses speech recognition (silence, a network blip, its
  own limits), it restarts while the recording is on;
- the screen is kept awake while recording.

Only a refusal (microphone or speech permission denied) stops transcription,
and even then the audio keeps recording and the person can type. Never add a
cut-off, idle timeout or maximum length to capture. If something must be
capped (for example, stored audio size), save the rest and say so.

## Release and data protection policy (standing, from the owner)

This is the permanent procedure for every change the owner asks for. It
doesn't depend on any conversation: follow it from this file.

**Standing authorization.** When the owner explicitly requests an update,
deploy it without asking again, provided every mandatory gate below passes.
Involve the owner only for:
- a genuine security risk;
- possible data loss;
- new spending;
- an irreversible operation;
- something that needs their personal sign-in.

**Never** overwrite or restore the live production database without their
explicit authorization. Recovery always goes into a new database
(DATA_PROTECTION.md → Recovery).

**How an update ships**
1. Implement the change on a `claude/` branch, following the rules above.
2. Run the mandatory gates; all must pass. CI runs them on every push:
   - `npm audit --omit=dev --audit-level=high`;
   - `npm run typecheck`;
   - `npm run test:rules` (0 failed);
   - `npm run build`;
   - `npm run test:db` (0 failed).
   Never skip, weaken or quarantine a test to get green.
3. A migration-bearing change must:
   - be additive;
   - add its step to `release/expected.json` (from production's current last
     migration to the new last one), listing any approved row
     transformations, usually none;
   - pass the rules test that checks the index.
4. Deploy: merge the reviewed branch into `claude/sharp-goldberg-8n2fxx`
   (Railway deploys it), with a merge commit and never a force-push. That
   deploy protects itself, and it can't be bypassed (src/db/release.ts,
   src/ops/protection.ts):
   - a production start never applies migrations except through the guarded
     migration;
   - the guarded migration drains every other writer, takes a pinned,
     checked, encrypted backup, restores it into a temporary database,
     migrates that copy and checks it row by row, checks the live database
     still equals the backup, migrates, checks again, and lets writers back
     in;
   - any failure before the migration leaves production unchanged, the new
     deploy doesn't start, and Railway keeps the old one;
   - every new commit takes a checked pre-deploy backup before it serves
     anything.
5. Check after the deploy: GitHub's deployment status for the commit (Railway
   reports it) must be `success`, which means `/readyz` passed (database up,
   schema matching the code). If it fails, investigate and fix on a branch,
   then redeploy; never force anything past a failed gate.
6. Tell the owner the update is live, in a sentence or two: what changed,
   and whether the backup and the checks passed.

**Automatic data protection, which runs without any session.** The board's
jobs run it (DATA_PROTECTION.md):
- nightly encrypted backups (daily, weekly, monthly), each checked and kept
  in the vault database;
- weekly encrypted off-site copies to Backblaze B2, once `BACKUP_S3_*` is set;
- a weekly restore test into a temporary database;
- retention that never removes a pinned or the only verified copy;
- alerts in the owner's Inbox.

Railway's native Postgres backups are turned on in Railway by the owner.

Credentials never go in chat or in the repository. Railway and Backblaze
settings are changed by the owner in those services, or by a session given
access through its secure credential settings.
