# Architecture

How the code fits together, for whoever changes it next — person or agent.
What each feature does for the studio is in [BOARD.md](BOARD.md) (the board),
[BOT.md](BOT.md) (the Discord bot) and [PARSER.md](PARSER.md) (reading messages).

## What it is

One Node process (TypeScript, ESM, Node 22) runs three things:

- **The bot** — a Discord client. Messages in the intake channels become
  *records* (a video, a revision, a daily batch…); messages in #tasks become
  tasks. It replies with what it read.
- **The board** — a server-rendered website (Fastify, no client framework, no
  build step for pages). Every page is one HTML document with its own CSS and
  a little inline JavaScript.
- **Background jobs** — cron and timers: opening the daily batches, the
  morning digest and overdue nudges, reading YouTube hourly, the Idea Feed,
  Competitors, and Claude's Story Lab ideas.

Postgres holds everything. `SERVICE=bot` or `SERVICE=web` splits the process
in two; the default runs both (`src/start.ts`).

## Where things live

```
src/
  start.ts            production entrypoint: prepares the DB, starts the bot, the schedule, the board
  preflight.ts        imported first by every entrypoint: checkConfig() and guardProcess() before anything loads
  config.ts           settings read once at start (+ checkConfig: fail fast on bad values)
  process.ts          guardProcess (a stray rejection is logged, not fatal) and graceful shutdown: onShutdown(name, fn, order) on SIGTERM/SIGINT
  context.ts          AsyncLocalStorage: who is acting (person, job, command, integration), the signed-in principal, a correlation id, and a job's lease fence (inTransaction checks it)
  auth/permissions.ts permissions, role presets, ROUTE_RULES (route → permission, deny by default), OWNER_ONLY, homeFor
  auth/scope.ts       channel/department scope (deny by default): SCOPED_ROUTES, entity channel checks, scopeClause for queries
  auth/totp.ts        RFC 6238 one-time codes and recovery codes (no library); db/mfa.ts holds the sign-in side
  auth/reauth.ts      sensitive-action re-authentication: REAUTH_MINUTES and the SENSITIVE route list (checked in server.ts)
  auth/classification.ts data classes (internal/confidential/restricted) and what may be shared with an AI provider
  production/blockers.ts HQ 4.0 Phase B (pure): heldUpBy (what stands between a video and upload; untracked steps are unknown, never done or late), consolidate (one finding per video or empty upload, from planIssues/deliverableIssues/lifecycleIssues), turnaround (measured median and 80th percentile vs the plan's assumptions); db/blockers.ts reads turnaround samples and open deliverables within a channel scope; shown in Production Control's Gaps view and on each video's stages page
  production/policy.ts production policies: scoped, dated deliverable deadlines (resolvePolicy, editingDeadlines), DST checks
  automation/rules.ts automation rules (pure): triggers, who each may notify, evaluate(); db/rules.ts candidates and runs; job "automation-rules"
  team/rules.ts       team rules (pure): delivery metrics, hiring moves, goal progress; db/team.ts knowledge (versions, acks), goals, cases, hiring; routes/pages team.ts
  production/schedule.ts the scheduling service (pure): canonicalItems (deliverables + legacy VO/edit + owner work, deduplicated), effort-based capacity, conflicts, candidate status with reasons, what-if scenarios
  production/deliverables.ts deliverable rules (pure): TRANSITIONS and transitionProblem (the one state table), Bits format check, review checklists, timeline bars, batch progress
  production/scriptreview.ts script review passes A–I (pure): stages, approval blockers, word diff (Myers); db/scriptreview.ts passes and findings
  ai/controls.ts      AI cost and access controls: atomic daily reservations (ai_usage_day), settings, estimates, usage history; page routes/aisettings.ts
  ecosystem/          the Ecosystem Bridge (foundation only, off): contracts.ts (provisional protocol, scopes, zod schemas,
                      forbidden private fields), bridge.ts (connections, HMAC signing, inbound checks, exports)
  db/quality.ts       system health and data-quality checks (fixed SQL, read-only); routes/pages system.ts at /integrations/system
  ops/inventory.ts    the preservation inventory: row counts and fingerprints compared before/after a restore or release
  voice/              Voice Intelligence: analysis.ts (departments, kinds, certainty, the prompt, pure matching/risk/duplicate rules),
                      context.ts (the directory Claude may see, scoped to the speaker), run.ts (the Claude call, caps, auto-filing),
                      apply.ts (what approving each kind does, with permission checks and undo); db/voice.ts; routes/pages voice.ts
  ops/backup.ts       the backup core shared by the board and npm run ops: snapshot dump, AES-256-GCM, verify, restore (new database only), rehearse, prune
  ops/protection.ts   data protection (DATA_PROTECTION.md): tiers and retention (pure), the catalog, nightly backup, off-site copy,
                      restore test, pre-deploy backup, the guarded migration (AUTO_RELEASE), recovery copies, status and alerts;
                      jobs/protection.ts schedules it; ops/s3.ts is the S3-compatible client (SigV4, no SDK); page at /settings/data
  catalog.ts          the categories and every channel — the source of truth for channels
  ai/assistant.ts     the assistant: a fixed, scoped, read-only snapshot, the prompt, local-only links, the daily cap (route in web/routes/assistant.ts)
  ai/claude.ts        the one Claude client (rebuilt when the key changes), askClaude(), modelFor(feature)
  parse/              message → record: rules, patterns, the Claude prompt, dates (derive.ts holds the date rules)
  bot/                Discord client, intake (records and tasks), the reply card; catchup.ts files messages sent during a freeze or outage once (intake_seen)
  db/                 every SQL query, one file per area; pool.ts (inTransaction, TLS), migrate.ts (checksums, advisory
                      lock, history check), release.ts (environment, start policy, assertSafeTarget), prepare.ts
    audit.ts          the append-only audit trail (audit(), redact()); crypto.ts sealed values (v2 keys, rotation)
    accounts.ts       accounts, sessions (hashed), invitations, resets, lockout; people.ts team, availability, policies, Shorts
    publications.ts   publication matches and their review queue; lifecycle.ts milestones; finvoid.ts finance voiding
    deliverables.ts   deliverables, versions, reviews, extension requests, review templates, Shorts batches (every list takes a scope)
    mfa.ts            two-step sign-in, recovery codes, temporary grants, the shared password's retirement switch
    passkeys.ts       WebAuthn passkeys (@simplewebauthn/server): credentials, single-use challenges; routes/passkeys.ts, web/passkey-script.ts
    maintenance.ts    the release write freeze (app_settings 'maintenance'): POSTs 503, jobs skip, the bot defers to bot/catchup.ts
    identity.ts       Who's who: editor names → people (decided by a person, audited), unknown channel names; page at /people/reconcile
    channelsettings.ts channel names and renames (channel_name_history keeps every earlier name; currentChannelName)
    migrations/       NNN_name.sql, applied in order, each in a transaction unless marked `-- migrate: no-transaction`
  jobs/               background work, every job through jobs/runner.ts (leases, heartbeat, timeouts, pause, history): schedule (batches, digest, nudge), hourly (YouTube + posting check),
                      ideas, competitors, storyideas, youtube, avatars, breakouts, postcheck,
                      network (channel totals, every video's views, the daily alerts),
                      analytics (YouTube Analytics: sign-in, each connected channel's days)
  web/
    server.ts         buildApp(): the app, its guards and every route module; startWeb(): jobs + listen
    routes/           one module per area: registerX(app) — the HTTP handlers (identity.ts: reauth, access review, custom roles, offboarding, security events)
    pages/            one module per page: renderX(shell, data) → HTML string
    page.ts           the frame every page shares: layout(), sidebar, bell, record rows, widgets, icons
    styles.ts         the stylesheet (the Sprint 01 design-system block is at the end: focus, nav groups, drawer, kpis…)
    csp.ts            Content-Security-Policy: SCRIPT_OPEN + applyNonce (a fresh nonce per page), BEHAVIOUR_SCRIPT (data- attributes
                      instead of inline handlers: data-confirm, data-autosubmit, data-copy, data-select…)
    executive.ts      the Executive Overview's model; lifecycle.ts a video's honest stage history (plus the seventeen CANONICAL_STAGES, WORKFLOW_TEMPLATES, plannedDeliverables); integrations.ts each integration's state
    people.ts         availability conflicts and workload (pure); shorts.ts the Shorts reserve (pure); videolist.ts list paging (pure)
    postcheck.ts      publication reconciliation: evidence, confirmed/probable/ambiguous/unmatched (pure)
    icons.ts          the Home Screen manifest and icons (PNG drawn in code; no service worker)
    shell.ts          what every page needs before rendering: sidebar counts, the work, gaps, notices
    http.ts           request/response helpers: safe redirects, safeDate, formText/formId, toCsv, wantsJson, originIsThisBoard
    html.ts           esc, safeUrl, safeHref, jsonForScript — the only ways outside text enters HTML
    auth.ts           the password check, session tokens, sign-in throttling
    moves.ts          moving a record with the rest of its channel's schedule, respacing a channel to a new upload frequency, and undo
    snapshot.ts       Calendar → Snapshot: a range of the calendar as one self-contained SVG poster (PNG made in the browser)
    reset.ts          Future reset's plan: overdue VOs spread a few a day, uploads after them (routes/pages reset.ts)
    evenout.ts        Even out uploads' plan: each channel's uploads on its frequency, the days evened out (routes/pages evenout.ts)
    bulkscripts.ts    Bulk add scripts: a paste split into scripts and doc links, each matched to its video (routes/scripts.ts, pages/bulkscripts.ts)
    channelreset.ts   Channel reset's plan: one channel's uploads on a clean run in a chosen order, each waiting until it can be ready (routes/pages channelreset.ts)
    evendeadlines.ts  Even out deadlines' plan: each VO six days before its upload, a few a day (routes/reset.ts, pages/evendeadlines.ts)
    work.ts           Ash's workload model (estimates, My Day, VO queue, forgotten work)
    production.ts     the production plan: each empty upload's latest safe and recommended assign-by days, videos at risk, the ranking, the coverage timeline's cells (pure)
    titlecheck.ts     the title check: each title read for who's in it and what happens between them (premise, roles), scored 0–100 with a reason (pure; names from stories/lore.ts)
    productiondata.ts gathers what the plan needs (schedule, prep days, narration, margin) — one call for the dashboard, /production and My Day's Focus
    routes/deliverables.ts + pages/deliverables.ts   the Deliverables board (kanban with drag and drop, timeline), each deliverable's review, a video's deliverables
    inbox.ts          the unified inbox: live items from executive decisions, deliverables and scheduling, per-person done/snooze (routes/pages inbox.ts; My Day's Needs you)
    pages/portal.ts   the contractor's side: their deliverables, handing in versions, asking for more time, time away (routes in deliverables.ts and security.ts /me)
    routes/growth.ts + pages/growth.ts   the growth plan: history, forecast, goal, simulation (rules in src/finance/forecast.ts)
    routes/invoices.ts + pages/invoices.ts   invoices: finance's checks, decisions and payment records; the contractor's /me/invoices (rules in src/finance/invoices.ts, queries in db/invoices.ts)
    finance/ bitsfeed/ competitors/   larger areas with their own routes.ts + pages.ts
    stories/          Story Lab's lore, dice, blueprints, idea scoring
  competitors/ finance/ ideas/ revisions/ tasks/ compilations/   each area's pure logic
  narration/status.ts the one VO status model (voStage, voApproved, readyForEditing)
  narration/rules.ts  whose VO each Stories video is (same rule as vo_owner() in SQL), states, stages, the first set-up's plan, the workflow's steps (VO_STEPS) and who's given VOs by themselves (autoNarratorFor)
  network/            Network Overview: periods, day figures and estimated revenue (compute.ts),
                      movers/momentum/health/milestones (insights.ts), alerts, the page's model
                      (overview.ts: readQuery → buildOverview), CSV exports; dataset.ts loads it all
scripts/
  test-rules.ts       the test suite (npm run test:rules) — no API key or database needed
  test-db.ts          the board on a real Postgres (npm run test:db): every migration, every page, the main actions
  test-db-sprint.ts   Sprint 01's database scenarios (release safety, reconciliation, identity, keys, jobs, permissions,
                      voiding, the bridge, people/Shorts/policies), run by test-db.ts; then test-db-s02.ts and test-db-s03.ts
                      (Sprint 03: write freeze, route policies, scope, identity, history integrity, passkeys, reconciliation;
                      test-db-dp.ts: data protection against a local signature-checking S3 stand-in; test-db-voice.ts: Voice)
  isolation.ts        imported by the tests: no sockets or fetch outside localhost, and the database must be local and *_test
  ops.ts              backup / verify / rehearse / gate / release / freeze / restore / inventory / check / prune / status / since / protect (npm run ops)
  rehearse-production.ts  the production rehearsal (npm run rehearse:production, under railway run): a read-only copy of
                      production restored locally, migrated, and checked for records, sign-in, credentials and pages
  keys.ts             stored-credential status, key generation and rotation (npm run keys); owner.ts the owner account;
                      repair.ts checksum repairs for the migration history
  eval.ts             scores the parser against evals/cases/ (needs ANTHROPIC_API_KEY)
  doctor.ts           preflight checks for a new setup
```

Rule of thumb for each layer:

| Layer | Holds | Must not |
|---|---|---|
| `db/` | SQL and row ↔ object mapping | know about HTTP or HTML |
| `parse/`, `work.ts`, area folders (`finance/`, `ideas/`…) | business rules, pure where possible | import from `web/routes` or `web/pages` |
| `web/routes/` | reading the request, calling db/logic, choosing the page or redirect | build HTML by hand, hold business rules that a job also needs |
| `web/pages/`, `page.ts` | turning data into HTML | query the database |
| `jobs/` | scheduling and running background work | duplicate logic a route also runs (share a function instead) |

## How a request flows

1. `server.ts` hooks, in order: POSTs marked `Sec-Fetch-Site: cross-site` or
   whose `Origin` names another site are refused (403); the cookies are put in
   async-local storage (`shell.ts` reads them); the principal is resolved
   (account session, or the legacy shared-password cookie as the owner) and
   anything outside `PUBLIC`/`PUBLIC_PREFIX` without one is sent to `/login`;
   `allowed()` checks the route's permission (ROUTE_RULES) and a
   channel-limited person can't open another channel's record; the rest of
   the request runs `actingAs` that person for the audit trail.
2. The route (in `routes/<area>.ts`) validates its input (`safeDate`,
   allow-lists, range tables like `COMP_BOUNDS`; a date is only ever a real
   day in 1970–2199, `isRealDate` in parse/derive.ts), calls `db/` and logic, then
   either renders a page — `renderX(await shell("area"), data)` — or
   redirects (only ever to `localPath()`/`refererPath()`).
3. On the way out every answer gets `nosniff`, `X-Frame-Options: SAMEORIGIN`,
   `Referrer-Policy: same-origin`, `Permissions-Policy` and (over https) HSTS;
   every page gets a Content-Security-Policy with a fresh script nonce and, when
   signed in, `Cache-Control: private, no-store`; and text over 1 KB is gzipped when the
   browser accepts it (pages carry their CSS inline, so this is most of their size).
4. Errors thrown anywhere reach the one error handler: logged with the route,
   answered with a plain page (or JSON for `Accept: application/json` /
   `x-fetch: 1`). Unknown routes get a 404 page.

Forms are plain HTML POSTs (`application/x-www-form-urlencoded`; receipts are
`multipart/form-data`, parsed in `finance/routes.ts`). A few endpoints answer
JSON for the pages' own `fetch` calls (the bell, calendar drags, Idea Feed
card actions).

## Sign-in and permissions

- **Accounts** (`accounts`, migration 069): email + scrypt password (12+
  characters), a role preset plus grants and denies, optional channel limits,
  status pending/active/suspended/deactivated. Sessions live in `sessions`
  (only the token's hash; cookie `sq_session`, 30 days, httpOnly, SameSite=Lax,
  Secure over https). Suspending or deactivating ends them at once.
- **The legacy shared password** (`DASHBOARD_PASSWORD` or Settings) still
  signs in, as the owner account (created on first use), so nothing changes
  for the owner. Its cookie keeps working as before.
- **Invitations and resets** are one-time links (hashed, expiring, single
  use). An accepted invitation waits for the owner to activate it; the board
  never sends email.
- **Lockout**: ten wrong passwords lock an account for a while; the old
  per-address throttling stays in front of it.
- **Authorization is deny by default**: `ROUTE_RULES` in `auth/permissions.ts`
  names the permission for each path and method; anything unlisted needs
  `production.view` (GET) or `production.edit` (POST). `OWNER_ONLY`
  (security, data recovery, the Ecosystem Bridge) can't be granted. A test
  opens every GET route as a contractor and fails if one answers beyond
  `/me` and `/account`.
- **GET never changes anything** that matters. Recording mode starts and
  ends with POSTs (`rec_session`).
- **The calendar feed** is checked by its own key; **the bridge endpoint** by
  its HMAC signature (and it answers 503 while the kill switch is off).
- A test (`Every route is behind the sign-in`) asks every registered route as
  a stranger and fails if one answers without sending them to `/login`.

## Sources of truth

| Thing | Lives in | Notes |
|---|---|---|
| Channels and categories | `catalog.ts` + `channel_settings` (renames, additions) | Applied at start and re-read every minute (`loadChannelSettings`). **Channel names are stored as text in ~20 tables**; a rename rewrites all of them in one transaction (`NAME_COLUMNS` in `db/channelsettings.ts`). A test fails if a migration adds a channel-name column that isn't listed. |
| API keys (Claude, YouTube, Tumblr) | `app_settings` (encrypted with `SESSION_SECRET`), else the env var | `db/keys.ts` writes the effective value into `process.env`, so features read `process.env.X` *when they run* — never cache a key at import. |
| Claude model per feature | `modelFor()` in `ai/claude.ts` | `ANTHROPIC_MODEL` for all, `IDEAS_MODEL` etc. per feature. |
| Daily limits | `IDEA_BOUNDS` (`db/ideas.ts`), `COMP_BOUNDS` (`db/competitors.ts`), `LIMIT_DEFS` (`db/keys.ts`) | The ranges every form and Settings → Limits use. |
| Dates and deadlines | `parse/derive.ts` (`ORG_TZ`, VO buffer, deadline time) | Everything is stored UTC and shown in `ORG_TZ`. Dates are `YYYY-MM-DD` strings in that zone. |
| Time estimates | `work_estimates` + defaults in `web/work.ts` | |
| Scripts removed from the Scripts tab | `script_hidden` (migration 061), `db/scripts.ts` (`hiddenScripts`, `setScriptHidden`) | Josh's board is read-only from here: × hides a row by its id on his board; the page and the script index (`refreshScriptIndex` in shell.ts) both leave hidden ones out. POST `/scripts/josh/hide`. |
| A day off's recurring work | `markDayOff`/`spreadOff`/`catchUpDaysOff` in `routes/calendar.ts`, `openRepeatsOn` in `db/tasks.ts`, `jobs/daysoff.ts` | Marking opens the day's batches (`openBatchesFor`, onDayOff) and repeating-task occurrences (ahead_for = the day) and puts them on My Day's day (`spreadOff`); the rest of the day's work spreads over the days before it. The job re-checks days off ahead every 4 hours: opens what's missing onto My Day, and pulls recurring work spread before a day off onto My Day (`pullDayOffRecurring` in db/records.ts). `doAhead` never caps day-off work. |
| Who's editing a video | `edit_assignments` (migration 060), `db/production.ts` (`videosToEdit`, `assignEditor`) | The queue's Assign video step (`editJob` in `web/production.ts`): a video done since `app_settings.edit_tracking_since`, not uploaded, with no row here. POST `/assign-video/:id`. |
| Which upload needs a video first | `web/production.ts` (`productionPlan`), fed by `web/productiondata.ts` | Lead time = `VO_BUFFER_DAYS` + a delegated channel's narrator's `turnaround_days` + the channel's prep days (`channel_settings.lead_days`, `LEAD_BOUNDS`/`leadFor` in `targets.ts`); the margin is `app_settings.assign_margin` (`MARGIN_BOUNDS`, `db/production.ts`). The dashboard's queue and timeline, `/production`, and `whatNext()` (via `assignUrgency`, the same clock as `urgency`) all read this one plan. Assign (`routes/production.ts`) files a video through `derive()` + `saveRecord()` with a `board:` source; `saveRecord` lets a later Discord post for it claim that row (`claimBoardAssignment`) rather than add a second. |
| A narrator's VO, step by step | `db/narration.ts` (`assignVo`, `approveScript`, `submitVo`, `requestRevisions`, `approveVo`, `unapproveVo`, `setCommentPinned`) | Each step runs in `step()`: the `vo_assignments` row locked, the step checked against its state (`VO_STEPS`), one line in `vo_events`. Approving writes exactly one `fin_expenses` row (kept in `expense_id`, unique) and sets the record done; undoing deletes it only while unpaid. `autoAssign()` (jobs/narration.ts, every 10 min) gives waiting VOs on activated channels out. Pay comes from the narrator's Finance pay model (`computePay`). Activation's every-4-days respacing is in routes/narration.ts (`respaceChannel` + `keepUndo`). |
| Whose VO a Stories video is | `vo_owner()` (migration 057) over `vo_assignments` + `channel_narration`; the same rule in `narration/rules.ts` | Every record is read with `vo_owner`, `vo_state`, `vo_narrator` (`COLUMNS` in `db/records.ts`). `typeOf()` returns null for a narrator's VO, so everything built on Ash's work items (My Day, VO Queue, Focus, loads, Future reset, the time log, Finance's owner minutes) drops it; SQL counts that mean "Ash's VOs" filter with `voOwnerSql()`. A test checks SQL and TS agree on every video. Never edits `records`. |
| Divisions (Network Overview's grouping) | `network_divisions` + `network_channels` (`db/network.ts`) | Seeded from the categories, then edited in Settings → Network & revenue. Separate from categories: nothing but Network Overview reads them. One division per channel. |
| A connected channel's views, subscribers, revenue | `network_analytics_days` (YouTube Analytics), keyed by YouTube channel id | Win over the public counts and RPM estimates day by day (`dayParts`/`dayRevenue` in `network/compute.ts`); days YouTube hasn't reported yet fall back. Google access is `network_analytics_links.refresh_token`, sealed like the API keys; the Google client is `app_settings` `google:client_*` or `GOOGLE_CLIENT_ID`/`GOOGLE_CLIENT_SECRET`. |
| RPM assumptions | `network_rpm`, one row per channel per `effective_from` | `rpmOn()` picks the row in force each day, so a new rate never rewrites earlier estimates. Revenue is always an estimate; Finance holds actuals. |
| Which videos the board sees | `uploads.board` | Network Overview also reads each channel's other format (`board = false`). Every board query on `uploads` filters `AND board`; add it to a new one. A video that left its channel (private, unlisted, deleted) is turned off with `gone_at` set and its old `board` kept in `gone_board` (`markGone` in jobs/youtube.ts, `releasePost` in jobs/postcheck.ts), and comes back when it's public again. |
| One running timer | `time_entries` with a unique index on the running row | Starting one stops the last in one locked transaction (`db/timers.ts`). |

## Database

- Plain SQL with `pg`; every query parameterised. Where a table or column name
  is chosen in code it comes from a fixed list, never from the request.
- `migrations/NNN_name.sql` run in order, each in its own transaction, under a
  PostgreSQL advisory lock, recorded in `schema_migrations` with a checksum
  (a changed applied file stops the start). **Local** starts migrate;
  **production and staging** starts refuse to run with pending migrations
  unless `MIGRATE_ON_START=true` — migrate deliberately with the release
  steps in DEPLOYMENT.md, after a verified backup. Migrations only ever
  add: `CREATE … IF NOT EXISTS`, `ADD COLUMN IF NOT EXISTS`, and data fixes
  that cope with rows already there. Never edit an applied migration — add the
  next number.
- Multi-step writes that must succeed together use `inTransaction()` from
  `db/pool.ts` (renames, moves with their channel, expenses with splits,
  compilations, the month grid, undo, timers).
- No database (`DATABASE_URL` unset): the bot still parses and replies; the
  board shows a "not connected" page.

## Background work

| Job | Where | When |
|---|---|---|
| Open daily batches | `jobs/schedule.ts` → `jobs/batches.ts` | each recurring channel's `opensAt` (ORG_TZ), and at boot |
| Morning digest, overdue nudge | `jobs/schedule.ts` | `DIGEST_CRON`, `NUDGE_CRON` (needs `DIGEST_CHANNEL_ID`) |
| YouTube read → posting check → breakouts → avatars → network read | `jobs/hourly.ts` (`runNetworkRead` in `jobs/network.ts`) | :07 every hour, and 20 s after boot; every video's views and the network alerts once a day (ET) |
| YouTube Analytics (connected channels) | `jobs/analytics.ts`, from `jobs/hourly.ts` | each channel every 6 hours (3 years on the first read, the last 10 days after); straight after connecting |
| Idea Feed (Tumblr + Claude) | `jobs/ideas.ts` | every minute (paced to the daily caps) |
| Competitors | `jobs/competitors.ts` | every 10 minutes (quota-budgeted) |
| Claude's Story Lab ideas | `jobs/storyideas.ts` | every 5 minutes, ≤ `STORYLAB_AI_DAILY` calls/day |
| Keys and channel settings re-read | `db/keys.ts`, `db/channelsettings.ts` | every minute |

Every job runs through `jobs/runner.ts`: a lease in `job_state` claimed by
one UPDATE (so two copies of the board never run it twice), a heartbeat,
abandoned-run recovery, a timeout, pause/resume, and a history row per run
(`job_runs`) shown in the Automation Centre. The finance bills job replaces
the old catch-up that ran on opening Finance pages.

The schedule runs with the bot half; the rest with the board half. Jobs catch
and log their own failures; a rejection nothing catches is logged by
`guardProcess()` rather than ending the process.

## External services

| Service | Used for | Code |
|---|---|---|
| Discord (discord.js) | intake, tasks, digest, nudges, breakout and missed-post messages | `bot/`, `jobs/` |
| Anthropic (official SDK) | parsing prose, revision summaries, finance voice notes, compilation packages, Idea Feed, Competitors, Story Lab | `ai/claude.ts` (`anthropic()`, `askClaude()`) |
| YouTube | uploads and views (Data API with a key; RSS feeds and channel pages without) | `jobs/youtube.ts`, `competitors/youtube.ts`, `jobs/avatars.ts` |
| YouTube Analytics (Google sign-in) | connected channels' daily views, subscribers, revenue | `jobs/analytics.ts`, `network/analytics.ts` |
| Tumblr API | the Idea Feed | `ideas/tumblr.ts` |
| Frame.io | link names (public pages), comments (API with `FRAMEIO_TOKEN`) | `parse/frameio.ts`, `revisions/comments.ts` |
| Google Docs | reading a shared script as plain text | `web/gdoc.ts` |
| The scriptwriter's board | the Scripts tab | `web/scriptcheck.ts` |

Every outbound call has a timeout. URLs from messages are only fetched when
their host is the expected one (Frame.io, docs.google.com, YouTube).

## Configuration

Every variable, with what it does, is in [.env.example](.env.example) — a test
fails if the code reads one that isn't listed there. `checkConfig()` stops the
process at start on values that would fail later (a misspelt time zone, a
number that isn't one). Required: `DATABASE_URL`, `DASHBOARD_PASSWORD` (board),
`DISCORD_TOKEN` (bot). Strongly recommended: `SESSION_SECRET`, `PUBLIC_URL`.

## Running, testing, building, deploying

```bash
npm install
cp .env.example .env        # fill in DATABASE_URL, DASHBOARD_PASSWORD (and DISCORD_TOKEN for the bot)
npm run web                 # the board on :8080 (migrates on start)
npm run bot                 # the bot
npm start                   # both, as deployed (after npm run build)

npm run typecheck           # tsc, strict, no unused locals/parameters
npm run test:rules          # the whole suite, ~900 checks, no keys or database needed
npm run test:db             # needs DATABASE_URL to a database named *test*: migrations, pages, actions
npm run build               # dist/ (tsc + migrations + the story corpus)
npm run eval                # parser accuracy against evals/cases/ (uses the API)
```

Deploys go to Railway (`railway.json`): Nixpacks builds with `npm run build`,
starts `npm start`, restarts on failure. Railway deploys the branch on push
and does **not** wait for CI. In production a start with pending migrations
refuses to run (unless `MIGRATE_ON_START=true`); see DEPLOYMENT.md for the
release order (backup → verify → migrate → deploy) and ROLLBACK_RUNBOOK.md.

## Rules to keep

1. **Escape at the point of output.** Text from anywhere outside the code goes
   into HTML through `esc()`; links from outside through `safeUrl()`/`safeHref()`;
   values in inline scripts through `jsonForScript()`.
2. **Redirect only to `localPath()`/`refererPath()`**, never to a value from the
   request as it is.
3. **Every route is behind the session** unless it's added to the public list
   in `server.ts` on purpose (the test enforces it).
4. **Read keys and models when used** (`process.env.X` at call time,
   `modelFor()`), because Settings changes them while running.
5. **One source of truth per setting**: a new limit gets a range table its form,
   its route and Settings → Limits all use.
6. **A new table that stores a channel name goes in `NAME_COLUMNS`.**
7. **Writes that must happen together go in `inTransaction()`.**
8. **Migrations only add**, and cope with existing rows. Never edit an applied one (its checksum is recorded).
10. **Record who changed what**: writes worth undoing or explaining call `audit()`; never put secrets in it (`redact` blanks the obvious keys, but don't rely on it).
11. **A new route gets a rule** in `ROUTE_RULES` if the default (production.view/edit) isn't right.
9. **Background work logs its failures** — never `.catch(() => {})` on
   something someone would want to know failed.
