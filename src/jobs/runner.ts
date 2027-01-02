/**
 * Running background jobs once, whatever the number of instances.
 *
 * Every job is defined once (JOBS below: what it does, its schedule, what
 * side effects it can have, how it's protected) and started through
 * scheduleJob(), which keeps the timing (node-cron or an interval) and adds:
 *
 *   single execution   a run first claims a LEASE on job_state in one short
 *                      UPDATE … WHERE lease expired RETURNING — no transaction
 *                      is held across the work or its network calls. The
 *                      holder renews the lease while it runs (heartbeat);
 *                      another instance (an overlapping deploy, a second
 *                      replica) finds it held and skips that tick.
 *   recovery           an instance killed mid-run stops renewing; its lease
 *                      expires and the next claim takes over, marking the run
 *                      it left "abandoned".
 *   timeouts           a run past its timeout is reported "timeout" and its
 *                      lease released (the work gets an AbortSignal).
 *   failures           recorded with the error; consecutive failures counted,
 *                      and the Automation Centre flags a job past its threshold.
 *                      Retries are the next scheduled tick (no tight loops).
 *   pause / resume     a paused job's ticks are skipped (recorded as skipped
 *                      only when run by hand).
 *   shutdown           on SIGTERM no new run starts; a running one gets the
 *                      grace period, then its lease is released.
 *
 * Idempotency of each job's own effects is documented in JOBS (what stops a
 * re-run doing something twice); the lease stops two runs at once.
 */
import type pg from "pg";
import { hostname } from "node:os";
import { randomBytes } from "node:crypto";
import cron from "node-cron";
import { actingAs, withFence } from "../context.js";
import { inTransaction, pool } from "../db/pool.js";
import { ORG_TZ } from "../parse/derive.js";
import { isShuttingDown, onShutdown } from "../process.js";

export type SideEffect = "internal-calc" | "internal-write" | "external-read" | "external-write" | "consequential";

export interface JobDef {
  name: string;
  label: string;
  purpose: string;
  schedule: string;
  effects: SideEffect[];
  /** How it's kept to one run at a time. */
  lock: string;
  /** What stops a re-run (after a crash, or a manual run) doing something twice. */
  idempotency: string;
  leaseMs: number;
  timeoutMs: number;
  /** Supports a dry run from the Automation Centre. */
  dryRun?: boolean;
  /** Deep link to the records it touches. */
  link?: string;
}

const LEASE = "PostgreSQL lease on job_state (claimed by a single UPDATE, renewed while running)";
const MIN = 60_000;

export const JOBS: JobDef[] = [
  { name: "hourly-read", label: "YouTube read and posting check", purpose: "Reads every linked channel's uploads and views, Network Overview's readings, finds videos posted after all (confirmed matches only), runs yesterday's posting check (pushing missed videos), announces breakouts, samples avatar colours.", schedule: "hourly at :07, and 20s after start", effects: ["external-read", "internal-write", "external-write"], lock: LEASE, idempotency: "Uploads upsert by video id; each channel-day is judged once (post_checks); matches are recorded in publication_matches; the missed-post Discord message is sent once per run and a day is never judged twice; breakouts are marked alerted before the next run.", leaseMs: 10 * MIN, timeoutMs: 45 * MIN, link: "/publications" },
  { name: "analytics", label: "YouTube Analytics", purpose: "Reads connected channels' daily views and revenue from YouTube Analytics.", schedule: "hourly at :07", effects: ["external-read", "internal-write"], lock: LEASE, idempotency: "Days are replaced per channel and date.", leaseMs: 10 * MIN, timeoutMs: 30 * MIN, link: "/network" },
  { name: "my-day-batches", label: "My Day's batches", purpose: "Opens the day's batches for the day My Day is on, if it moved on before they opened.", schedule: "hourly at :07", effects: ["internal-write"], lock: LEASE, idempotency: "One batch per channel and day (unique), so opening again does nothing.", leaseMs: 5 * MIN, timeoutMs: 5 * MIN, link: "/my-day" },
  { name: "narration-assign", label: "Narrator auto-assign", purpose: "Gives VOs waiting on an activated channel to its narrator. Sends nothing to narrators.", schedule: "every 10 minutes", effects: ["internal-write"], lock: LEASE, idempotency: "Only unassigned VOs are assigned; a second pass finds none.", leaseMs: 5 * MIN, timeoutMs: 5 * MIN, link: "/narration" },
  { name: "days-off", label: "Days off catch-up", purpose: "Opens batches and repeating tasks that fall on a day off ahead and spreads them over the working days before it.", schedule: "every 4 hours at :07", effects: ["internal-write"], lock: LEASE, idempotency: "Moves are recorded (day_off_moves) and an item already brought ahead isn't moved again.", leaseMs: 5 * MIN, timeoutMs: 10 * MIN, link: "/calendar" },
  { name: "batches-open", label: "Daily batches", purpose: "Opens each day's Bits, Reading and movie batches at their opening times, and catches up after a restart.", schedule: "at each opening time (ET), and at start", effects: ["internal-write"], lock: LEASE, idempotency: "One batch per channel and day (unique constraint).", leaseMs: 5 * MIN, timeoutMs: 10 * MIN, link: "/recurring" },
  { name: "finance-bills", label: "Recurring bills", purpose: "Posts recurring expenses that have come due (no payment is made; they're recorded as unpaid).", schedule: "hourly at :17, and 60s after start", effects: ["internal-write"], lock: LEASE, idempotency: "One posting per recurring bill and date (ON CONFLICT (recurring_id, date)).", leaseMs: 5 * MIN, timeoutMs: 5 * MIN, dryRun: true, link: "/finance" },
  { name: "automation-rules", label: "Automation rules", purpose: "Checks the rules set in Automation rules and puts their notices in the Inbox. Nothing leaves the board.", schedule: "hourly at :37, and 90s after start", effects: ["internal-write"], lock: LEASE, idempotency: "Each rule fires once per event (automation_rule_runs is unique per rule and event key).", leaseMs: 5 * MIN, timeoutMs: 5 * MIN, dryRun: true, link: "/automation/rules" },
  { name: "digest", label: "Morning digest", purpose: "Posts the morning digest to the Discord digest channel.", schedule: "DIGEST_CRON (default 8:00 ET)", effects: ["external-write"], lock: LEASE, idempotency: "The digests table records the day it went out; a second run says it already went out.", leaseMs: 5 * MIN, timeoutMs: 5 * MIN },
  { name: "nudge", label: "Overdue nudges", purpose: "Flags newly overdue work in the Discord digest channel.", schedule: "NUDGE_CRON (default hourly at :05)", effects: ["external-write"], lock: LEASE, idempotency: "The nudges table records each record flagged; it's never flagged twice.", leaseMs: 5 * MIN, timeoutMs: 5 * MIN },
  { name: "idea-feed", label: "Idea Feed", purpose: "Reads Tumblr tags and analyses promising posts with Claude, within the daily caps.", schedule: "every few minutes (IDEAS_TICK_MS)", effects: ["external-read", "internal-write"], lock: LEASE, idempotency: "Posts are kept by Tumblr id; analyses by post; daily usage caps.", leaseMs: 10 * MIN, timeoutMs: 15 * MIN, link: "/ideas" },
  { name: "competitors", label: "Competitors", purpose: "Reads competitor channels and works out their concepts, within the daily caps.", schedule: "every few minutes (COMPETITORS_TICK_MS)", effects: ["external-read", "internal-write"], lock: LEASE, idempotency: "Videos kept by id; daily quota and Claude caps.", leaseMs: 10 * MIN, timeoutMs: 15 * MIN, link: "/competitors" },
  { name: "data-backup", label: "Automatic backup", purpose: "Backs up the whole database (daily; the first of each week and month kept longer), checks the file reads back, copies weekly and monthly backups off Railway encrypted, and applies retention. Never removes a pinned, the newest verified or the only verified backup.", schedule: "daily at 3:20 ET", effects: ["internal-write", "external-write"], lock: `${LEASE}, plus the data-protection advisory lock`, idempotency: "Each run makes a new, separately named backup; the catalog is unique per file; retention moves files aside before deleting them a week later.", leaseMs: 30 * MIN, timeoutMs: 90 * MIN, link: "/settings/data" },
  { name: "restore-test", label: "Restore test", purpose: "Restores the newest checked backup (the off-site copy when there is one) into a temporary database, compares every table, identifier and row, then drops it. The live database is never touched.", schedule: "Sundays at 4:40 ET", effects: ["internal-write", "external-read"], lock: `${LEASE}, plus the data-protection advisory lock`, idempotency: "Works on its own temporary database (dropped afterwards); only the result is recorded.", leaseMs: 30 * MIN, timeoutMs: 90 * MIN, link: "/settings/data" },
  { name: "story-ideas", label: "Story Lab ideas", purpose: "Keeps each Stories channel's Claude-written ideas topped up, within the daily cap.", schedule: "every few minutes (STORYLAB_AI_TICK_MS)", effects: ["external-read", "internal-write"], lock: LEASE, idempotency: "Runs counted per day (lab_ai_runs); a channel already full gets none.", leaseMs: 10 * MIN, timeoutMs: 15 * MIN, link: "/story-lab" },
];

export const jobDef = (name: string) => JOBS.find((j) => j.name === name);

export const INSTANCE = `${hostname()}-${process.pid}-${randomBytes(3).toString("hex")}`;

export interface JobContext {
  signal: AbortSignal;
  dryRun: boolean;
  trigger: RunTrigger;
  /** This run's fencing token. */
  runId: number;
  /** Throws StaleWorkerError unless this run still holds the lease (call before a consequential write; pass the transaction's client to lock the lease row for it). */
  assertOwner: (db?: Pick<pg.PoolClient, "query">) => Promise<void>;
  /**
   * At-most-once external send: records `key` first, then runs `send`. If
   * the key was already recorded (by any run, any instance), it isn't sent
   * again. A send that fails part-way stays recorded as failed and isn't
   * retried automatically (the owner can see it in the Automation Centre).
   */
  sendOnce: (key: string, send: () => Promise<void>) => Promise<"sent" | "already">;
}
export type JobWork = (ctx: JobContext) => Promise<string | void>;

export class StaleWorkerError extends Error {
  constructor(name: string) {
    super(`${name}: this run no longer holds the job's lease (it timed out or another worker took over); nothing was written`);
    this.name = "StaleWorkerError";
  }
}

/** How long a run that ignored its timeout keeps the lease (and the job) before another worker may take over. */
const HARD_CAP_FACTOR = 3;
export type RunTrigger = "schedule" | "boot" | "manual" | "dry-run";

const running = new Map<string, Promise<unknown>>();

/** Claim the job's lease. Returns the run id, or null when another holds it or it's paused. */
export async function claim(name: string, trigger: RunTrigger, leaseMs: number, actor: string | null = null): Promise<{ runId: number } | { skipped: "paused" | "held" }> {
  await pool.query("INSERT INTO job_state (name) VALUES ($1) ON CONFLICT DO NOTHING", [name]);
  // One transaction: take the lease, record the run, and make the run's id the lease's fencing token.
  return inTransaction(async (c) => {
    const { rows } = await c.query(
      `UPDATE job_state SET lease_owner = $2, lease_until = now() + make_interval(secs => $3::double precision / 1000), last_started_at = now(), updated_at = now()
        WHERE name = $1 AND (NOT paused OR $4) AND (lease_until IS NULL OR lease_until < now())
        RETURNING running_run_id, paused`,
      [name, INSTANCE, leaseMs, trigger === "manual" || trigger === "dry-run"],
    );
    if (!rows[0]) {
      const st = await c.query("SELECT paused FROM job_state WHERE name = $1", [name]);
      return { skipped: st.rows[0]?.paused ? ("paused" as const) : ("held" as const) };
    }
    // A run left "running" by a worker whose lease expired was interrupted.
    if (rows[0].running_run_id) {
      await c.query("UPDATE job_runs SET status = 'abandoned', finished_at = now(), error = 'its worker stopped or lost the lease before it finished' WHERE id = $1 AND status IN ('running', 'timeout')", [rows[0].running_run_id]);
    }
    const run = await c.query("INSERT INTO job_runs (name, trigger, instance, status, actor) VALUES ($1, $2, $3, 'running', $4) RETURNING id", [name, trigger, INSTANCE, actor]);
    const runId = Number(run.rows[0].id);
    await c.query("UPDATE job_state SET running_run_id = $2, lease_token = $2 WHERE name = $1", [name, runId]);
    return { runId };
  });
}

/** Whether this run still holds the lease (optionally locking the lease row in the caller's transaction). */
export async function ownsLease(name: string, runId: number, db: Pick<pg.PoolClient, "query"> = pool, lock = false): Promise<boolean> {
  const { rows } = await db.query(`SELECT 1 FROM job_state WHERE name = $1 AND lease_token = $2 AND lease_until > now()${lock ? " FOR UPDATE" : ""}`, [name, runId]);
  return rows.length > 0;
}

async function finish(name: string, runId: number, status: "ok" | "failed" | "timeout" | "stale", started: number, summary: string | null, error: string | null, release = true): Promise<void> {
  const ms = Date.now() - started;
  await pool.query("UPDATE job_runs SET status = $2, finished_at = now(), summary = $3, error = $4, duration_ms = $5 WHERE id = $1 AND status IN ('running', 'timeout')", [runId, status === "stale" ? "abandoned" : status, summary?.slice(0, 500) ?? null, error?.slice(0, 1000) ?? null, ms]);
  // Only the run that holds the token may release it or record the job's state: a stale run never clears a newer run's lease.
  await pool.query(
    `UPDATE job_state SET ${release ? "lease_owner = NULL, lease_until = NULL, running_run_id = NULL, lease_token = NULL," : ""} last_finished_at = now(), last_status = $2, last_error = $3,
            last_duration_ms = $4, last_ok_at = CASE WHEN $2 = 'ok' THEN now() ELSE last_ok_at END,
            consecutive_failures = CASE WHEN $2 = 'ok' THEN 0 ELSE consecutive_failures + 1 END, updated_at = now()
      WHERE name = $1 AND lease_token = $5`,
    [name, status === "stale" ? "failed" : status, error?.slice(0, 1000) ?? null, ms, runId],
  );
}

/**
 * Run a job now, if its lease can be claimed. Returns what happened. Never
 * throws: failures are recorded and logged with the job's name.
 */
export async function runJob(name: string, work: JobWork, opts: { trigger?: RunTrigger; actor?: string | null; /** Tests only: shorter lease, timeout and heartbeat. */ limits?: { leaseMs?: number; timeoutMs?: number; beatMs?: number } } = {}): Promise<{ status: string; summary?: string; error?: string }> {
  const base = jobDef(name);
  const def = base && opts.limits ? { ...base, leaseMs: opts.limits.leaseMs ?? base.leaseMs, timeoutMs: opts.limits.timeoutMs ?? base.timeoutMs } : base;
  const trigger = opts.trigger ?? "schedule";
  if (!def) return { status: "failed", error: `unknown job ${name}` };
  if (isShuttingDown()) return { status: "skipped", summary: "shutting down" };
  if (running.has(name)) return { status: "skipped", summary: "already running here" };
  // The release write freeze: nothing runs until it's lifted (db/maintenance.ts). A dry run still may: it writes nothing.
  if (trigger !== "dry-run") {
    const { maintenance } = await import("../db/maintenance.js");
    if ((await maintenance()).on) return { status: "skipped", summary: "the board is frozen for a release" };
  }
  let claimed: Awaited<ReturnType<typeof claim>>;
  try {
    claimed = await claim(name, trigger, def.leaseMs, opts.actor ?? null);
  } catch (err) {
    console.error(`[jobs] ${name}: couldn't claim its lease:`, err);
    return { status: "failed", error: "couldn't claim the lease" };
  }
  if ("skipped" in claimed) {
    if (trigger === "manual" || trigger === "dry-run") await pool.query("INSERT INTO job_runs (name, trigger, instance, status, summary, finished_at, actor) VALUES ($1, $2, $3, 'skipped', $4, now(), $5)", [name, trigger, INSTANCE, claimed.skipped === "paused" ? "paused" : "another run holds the lease", opts.actor ?? null]).catch(() => undefined);
    return { status: "skipped", summary: claimed.skipped };
  }
  const { runId } = claimed;
  const started = Date.now();
  const ctrl = new AbortController();
  let lost = false;
  const renew = async () => {
    const r = await pool.query("UPDATE job_state SET lease_until = now() + make_interval(secs => $3::double precision / 1000) WHERE name = $1 AND lease_token = $2 RETURNING 1", [name, runId, def.leaseMs]);
    if (!r.rows.length && !lost) {
      lost = true;
      ctrl.abort();
      console.error(`[jobs] ${name}: run ${runId} lost its lease; asking it to stop`);
    }
  };
  let beat: NodeJS.Timeout | undefined = setInterval(() => void renew().catch((err) => console.error(`[jobs] ${name}: heartbeat failed:`, err)), opts.limits?.beatMs ?? Math.max(1_000, Math.floor(def.leaseMs / 3)));
  beat.unref();
  const stopBeat = () => { if (beat) clearInterval(beat); beat = undefined; };
  const ctx: JobContext = {
    signal: ctrl.signal,
    dryRun: trigger === "dry-run",
    trigger,
    runId,
    assertOwner: async (db) => {
      if (ctrl.signal.aborted || !(await ownsLease(name, runId, db ?? pool, Boolean(db)))) throw new StaleWorkerError(name);
    },
    sendOnce: async (key, send) => {
      await ctx.assertOwner();
      const claimedKey = await pool.query("INSERT INTO job_outbox (job, key, run_id) VALUES ($1, $2, $3) ON CONFLICT (job, key) DO NOTHING RETURNING id", [name, key.slice(0, 200), runId]);
      if (!claimedKey.rows.length) return "already";
      try {
        await send();
        await pool.query("UPDATE job_outbox SET status = 'sent', finished_at = now() WHERE id = $1", [claimedKey.rows[0].id]);
        return "sent";
      } catch (err) {
        await pool.query("UPDATE job_outbox SET status = 'failed', finished_at = now(), detail = $2 WHERE id = $1", [claimedKey.rows[0].id, String(err).slice(0, 500)]).catch(() => undefined);
        throw err;
      }
    },
  };
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => (ctrl.abort(), resolve("timeout")), def.timeoutMs);
    timer.unref();
  });
  const actor = { type: "automation" as const, id: null, label: `job:${name}` };
  // Every transaction the job opens checks the lease first (S03-F13): transactional fencing, not just at the start.
  const task = actingAs(actor, `job:${name}`, () => withFence((db) => ctx.assertOwner(db as Pick<pg.PoolClient, "query">), () => work(ctx)), `run-${runId}`);
  const settled = task.then(() => undefined, () => undefined);
  running.set(name, settled);
  try {
    const outcome = await Promise.race([task.then((s) => ({ s })), timeout]);
    if (outcome === "timeout") {
      // The run was asked to stop. It keeps the lease (and its heartbeat) until it actually does, up to a hard cap,
      // so no other worker starts the same job underneath it; its consequential writes are fenced by assertOwner.
      console.error(`[jobs] ${name}: timed out; waiting for it to stop`);
      await finish(name, runId, "timeout", started, null, `didn't finish within ${Math.round(def.timeoutMs / 60_000)} minutes`, false);
      const cap = new Promise<"cap">((r) => setTimeout(() => r("cap"), def.timeoutMs * (HARD_CAP_FACTOR - 1)).unref());
      const after = await Promise.race([settled.then(() => "stopped" as const), cap]);
      stopBeat();
      if (after === "stopped") await pool.query("UPDATE job_state SET lease_owner = NULL, lease_until = NULL, running_run_id = NULL, lease_token = NULL WHERE name = $1 AND lease_token = $2", [name, runId]);
      else console.error(`[jobs] ${name}: run ${runId} ignored its timeout; its lease is left to expire, and it can no longer write`);
      return { status: "timeout" };
    }
    const summary = typeof outcome.s === "string" ? outcome.s : null;
    await finish(name, runId, lost ? "stale" : "ok", started, summary, lost ? "finished after losing its lease" : null);
    return { status: lost ? "stale" : "ok", summary: summary ?? undefined };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const stale = err instanceof StaleWorkerError;
    console.error(`[jobs] ${name} ${stale ? "stopped (stale worker)" : "failed"}:`, err);
    await finish(name, runId, stale ? "stale" : "failed", started, null, msg).catch((e) => console.error(`[jobs] ${name}: couldn't record its failure:`, e));
    return { status: stale ? "stale" : "failed", error: msg };
  } finally {
    stopBeat();
    if (timer) clearTimeout(timer);
    // The same instance won't start the job again until this run has really stopped.
    void settled.then(() => running.delete(name));
  }
}

/** The work each scheduled job runs, for manual runs from the Automation Centre. */
const registered = new Map<string, JobWork>();
export const registeredWork = (name: string) => registered.get(name);

/**
 * Schedule a job: a cron expression (in the studio's zone) or an interval,
 * plus an optional first run shortly after start. Each tick goes through runJob.
 */
export function scheduleJob(name: string, work: JobWork, when: { cron?: string; everyMs?: number; bootDelayMs?: number }): void {
  registered.set(name, work);
  const tick = (trigger: RunTrigger) => void runJob(name, work, { trigger });
  if (when.cron) cron.schedule(when.cron, () => tick("schedule"), { timezone: ORG_TZ });
  if (when.everyMs) setInterval(() => tick("schedule"), when.everyMs).unref();
  if (when.bootDelayMs !== undefined) setTimeout(() => tick("boot"), when.bootDelayMs).unref();
}

onShutdown("background jobs", async () => {
  await Promise.all([...running.values()]);
  // Anything still held by this instance is released so another can take over at once.
  await pool.query("UPDATE job_state SET lease_owner = NULL, lease_until = NULL, lease_token = NULL WHERE lease_owner = $1", [INSTANCE]).catch(() => undefined);
}, 20);

// ── reading, for the Automation Centre ─────────────────────────────────────

export interface JobStatus {
  def: JobDef;
  paused: boolean;
  running: boolean;
  lastStartedAt: Date | null;
  lastFinishedAt: Date | null;
  lastOkAt: Date | null;
  lastStatus: string | null;
  lastError: string | null;
  lastDurationMs: number | null;
  failures: number;
  alertAfter: number;
}

export async function jobStatuses(): Promise<JobStatus[]> {
  const { rows } = await pool.query("SELECT * FROM job_state").catch(() => ({ rows: [] as Array<Record<string, unknown>> }));
  const by = new Map(rows.map((r) => [String(r.name), r]));
  return JOBS.map((def) => {
    const r = by.get(def.name);
    return {
      def,
      paused: Boolean(r?.paused),
      running: Boolean(r?.lease_until && (r.lease_until as Date) > new Date()),
      lastStartedAt: (r?.last_started_at as Date) ?? null,
      lastFinishedAt: (r?.last_finished_at as Date) ?? null,
      lastOkAt: (r?.last_ok_at as Date) ?? null,
      lastStatus: (r?.last_status as string) ?? null,
      lastError: (r?.last_error as string) ?? null,
      lastDurationMs: r?.last_duration_ms === null || r?.last_duration_ms === undefined ? null : Number(r.last_duration_ms),
      failures: Number(r?.consecutive_failures ?? 0),
      alertAfter: Number(r?.alert_after_failures ?? 3),
    };
  });
}

export async function jobRuns(name: string | null, limit = 50): Promise<Array<{ id: number; name: string; trigger: string; status: string; startedAt: Date; finishedAt: Date | null; summary: string | null; error: string | null; durationMs: number | null; actor: string | null }>> {
  const { rows } = await pool.query(`SELECT * FROM job_runs ${name ? "WHERE name = $2" : ""} ORDER BY id DESC LIMIT $1`, name ? [limit, name] : [limit]).catch(() => ({ rows: [] as Array<Record<string, unknown>> }));
  return rows.map((r) => ({ id: Number(r.id), name: String(r.name), trigger: String(r.trigger), status: String(r.status), startedAt: r.started_at as Date, finishedAt: (r.finished_at as Date) ?? null, summary: (r.summary as string) ?? null, error: (r.error as string) ?? null, durationMs: r.duration_ms === null ? null : Number(r.duration_ms), actor: (r.actor as string) ?? null }));
}

export async function setPaused(name: string, paused: boolean, by: string): Promise<boolean> {
  if (!jobDef(name)) return false;
  await pool.query(
    `INSERT INTO job_state (name, paused, paused_at, paused_by) VALUES ($1, $2, CASE WHEN $2 THEN now() END, $3)
     ON CONFLICT (name) DO UPDATE SET paused = $2, paused_at = CASE WHEN $2 THEN now() END, paused_by = $3, updated_at = now()`,
    [name, paused, by],
  );
  return true;
}

export async function setAlertThreshold(name: string, n: number): Promise<void> {
  await pool.query("INSERT INTO job_state (name, alert_after_failures) VALUES ($1, $2) ON CONFLICT (name) DO UPDATE SET alert_after_failures = $2", [name, Math.max(1, Math.min(50, Math.round(n)))]);
}
