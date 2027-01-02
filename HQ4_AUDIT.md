# Specular HQ 4.0: platform audit and plan

An audit of the live board (`5f355d4`, with Sprint 03, Data protection and
Voice) against the 4.0 brief. It says what each capability actually does
today and what 4.0 changes. 4.0 ships in phases; each phase goes through the
standing release procedure (CLAUDE.md) and is live before the next starts.

**Key:**
- **Done**: implemented and tested;
- **Unverified**: implemented, but not yet exercised on real data;
- **Partial**: some of it exists;
- **Duplicate**: two versions of the same thing;
- **Needs access**: blocked on something only the owner can provide;
- **Missing**: not built yet.

## Capability classification

| Area | Capability | Status | Notes / 4.0 action |
|---|---|---|---|
| Production | Video lifecycle (17 stages), deliverables, transitions with version checks | Done | One state table (`production/deliverables.ts`). Phase B: workflow templates per content type. |
| Production | Script review passes A–I, blocking findings, word diff | Done | Keep as the authoritative review. |
| Production | Scheduling: effort capacity, candidates with reasons, latest-safe dates | Done | Phase B: measured turnaround beside the plan's assumptions (Gaps view). The plan itself still uses the settings; it doesn't switch to measured times on its own. |
| Production | Gap detection (unassigned upload slots, missing VO or script) | Done | Phase B: Production Control → Gaps, one finding per video or upload (production/blockers.ts). |
| Production | Dependency / critical-path view | Done | Phase B: "What's holding it up" on each video, from the lifecycle's dependencies; untracked steps are shown as unknown. |
| Production | Shorts batches, Bits format checks | Done | Rules stay owner-configured. |
| Calendar | Month/week/day views, days off, moving dates with Undo | Done | Phase C: draft planning (preview before applying), drag to move with the affected dependencies shown. |
| Calendar | Old and new scheduling pages side by side | Duplicate | `/production/schedule` is authoritative. Phase C: retire what the calendar repeats. |
| People | Accounts, roles, permissions, channel scopes, MFA, passkeys | Done | Server-side on every route (a test fails any unmapped route). |
| People | Workload, capacity, availability windows | Partial | Phase C: recorded workload shown apart from assumed capacity; availability in suggestions. |
| People | Delivery metrics, cases, hiring, knowledge with acknowledgements | Done | Phase D: disputed-record correction flow. |
| Finance | Income, expenses, recurring bills, void with restore, profitability, forecasts | Done | Integer cents throughout. |
| Finance | Invoices: submission, verification against logged work, duplicates, payments, reversals | Done | — |
| Finance | Anomalies (duplicate payments, unusual cost changes, subscription increases) | Partial | Duplicates are caught at entry. Phase D: a periodic anomaly scan into the Inbox. |
| Analytics | YouTube Data + Analytics (views, revenue), breakouts, Shorts performance | Unverified | Reads with the owner's connected channels. Freshness shown. Phase E: normalised comparisons by video age and format. |
| Research | Idea Feed, Competitors, Story Lab | Done | Concepts only; no copying of scripts or art. |
| Discord | Intake to records and tasks, catch-up after outages, digest, nudges | Done | Phase F: draft announcements and reminders, posted only after approval. |
| Knowledge | Policies and guides, versioned, with acknowledgements | Done | Phase D: effective dates; a decision journal (Voice decisions are already logged). |
| Intelligence | Inbox (ranked, permission-filtered), Executive Overview, automation rules | Done | Phase E: executive modules answering the brief's seven questions directly. |
| Assistant | Read-only answers from a scoped snapshot | Partial | Phase E: deterministic services for totals and deadlines; more sources. |
| Voice | Capture, transcription, analysis, proposals, approvals, recap | Done (live) | Runs until you stop it (standing rule). Transcripts go to search in Phase E. |
| Search | Command palette and search across records | Partial | Phase E: recent records, saved searches, more record types. |
| Ecosystem Bridge | Signed, replay-protected, scope-granted exchange | Done (off) | **Fixed in Phase A:** five outbound scopes answered "not yet produced". They now return real, minimal data, and an unknown scope is refused. Needs access: a real Ash HQ / Entertainment OS peer. |
| System health | Integrations page | Partial | **Fixed in Phase A:** adds the database (measured), backups (from what actually ran) and the Bridge (off unless live and enabled). |
| Data protection | Nightly backups, vault, restore tests, guarded migrations, drain | Done (live) | Needs access: Backblaze B2 keys and Railway's Postgres backups (owner sign-in). |
| Design | Dark theme, phone layouts, motion with reduced-motion support | Partial | Phase G: light theme, one set of tokens, remove patterns that aren't used. |
| Performance | Gzip, page budgets | Unverified | Phase G: measured before and after on synthetic volume. |

## Placeholders and misleading states found

- **Bridge scopes with a placeholder payload** (finance summary, commitments,
  milestones, vacation coverage, published coverage). **Fixed:** they now
  return real data.
- **The Integrations page didn't show the database, backups or the Bridge.**
  **Fixed.**
- **No state anywhere reports an integration as working without a recent
  success.** Integration states are evidence-based ("configured" until
  something actually succeeds). Kept.
- **The Bridge settings page says "foundation only".** That's accurate (no
  real peer yet) and it stays until a peer connects.

## Phases

| Phase | Scope | Status |
|---|---|---|
| A | Real Bridge data; System Health; this audit; the permanent quality standard | Live |
| B | Production: a consolidated gap list, "what's holding it up" per video, measured versus assumed turnaround (workflow templates already existed from Sprint 03) | This release |
| C | Calendar draft planning and dragging with dependencies; workload versus capacity; retire duplicate scheduling views | — |
| D | Finance anomaly scan; decision journal; policy effective dates; correcting disputed people records | — |
| E | Executive command centre modules; assistant with deterministic services; search (recent records, saved searches, transcripts); normalised analytics comparisons | — |
| F | Communication drafts (announcements, reminders, revision requests) with approval before posting | — |
| G | Design system and light theme; measured performance work; the 4.0 review archive with screenshots | — |

**What stays with the owner:**
- keys for Backblaze B2 and Railway's Postgres backups;
- connecting a real Ash HQ or Entertainment OS peer;
- approving any message the board would post to Discord.
