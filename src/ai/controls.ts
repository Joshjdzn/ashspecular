/**
 * AI cost and access controls (Sprint 03 S03-F14). Settings live in
 * app_settings and are read at call time, so Settings changes them while the
 * board runs:
 *   ai.enabled.<feature>      on/off per feature (default on)
 *   ai.global_daily_cap       assistant questions a day across the studio (AI_BOUNDS)
 *   ai.max_tokens             the answer's token limit (AI_BOUNDS)
 *   ai.monthly_budget_cents   stop when the month's estimated cost reaches it (0 = no budget)
 *   ai.price_in / ai.price_out  cents per million tokens, for estimates (0 = not set: no estimate shown)
 *   ai.share_confidential     may confidential data (money, contractor terms) go to the provider (default no)
 * Reservations are atomic: one conditional upsert per key per day.
 */
import { pool, type Db } from "../db/pool.js";

export const AI_BOUNDS = {
  globalDailyCap: { min: 1, max: 5000, fallback: 300 },
  maxTokens: { min: 200, max: 8000, fallback: 1500 },
  budgetCents: { min: 0, max: 10_000_000, fallback: 0 },
  priceCents: { min: 0, max: 1_000_000, fallback: 0 },
} as const;
const bounded = (v: unknown, b: { min: number; max: number; fallback: number }) => {
  const n = Math.round(Number(v));
  return v !== undefined && v !== null && v !== "" && Number.isFinite(n) && n >= b.min && n <= b.max ? n : b.fallback;
};

export interface AiSettings { enabled: Record<string, boolean>; globalDailyCap: number; maxTokens: number; budgetCents: number; priceIn: number; priceOut: number; shareConfidential: boolean }

export async function aiSettings(db: Db = pool): Promise<AiSettings> {
  const { rows } = await db.query("SELECT key, value FROM app_settings WHERE key LIKE 'ai.%'");
  const v = new Map(rows.map((r) => [String(r.key), String(r.value)]));
  const enabled: Record<string, boolean> = {};
  for (const [k, x] of v) if (k.startsWith("ai.enabled.")) enabled[k.slice(11)] = x !== "off";
  return {
    enabled, globalDailyCap: bounded(v.get("ai.global_daily_cap"), AI_BOUNDS.globalDailyCap), maxTokens: bounded(v.get("ai.max_tokens"), AI_BOUNDS.maxTokens),
    budgetCents: bounded(v.get("ai.monthly_budget_cents"), AI_BOUNDS.budgetCents), priceIn: bounded(v.get("ai.price_in"), AI_BOUNDS.priceCents), priceOut: bounded(v.get("ai.price_out"), AI_BOUNDS.priceCents),
    shareConfidential: v.get("ai.share_confidential") === "on",
  };
}

export const featureOn = (s: AiSettings, feature: string) => s.enabled[feature] !== false;

/** Estimated cost in cents of some token counts at the configured prices (null when prices aren't set). */
export function estimateCents(s: Pick<AiSettings, "priceIn" | "priceOut">, inputTokens: number, outputTokens: number): number | null {
  if (!s.priceIn && !s.priceOut) return null;
  return Math.round((inputTokens * s.priceIn + outputTokens * s.priceOut) / 1_000_000);
}

export async function monthCostCents(s: AiSettings, db: Db = pool): Promise<number | null> {
  const { rows } = await db.query("SELECT COALESCE(sum(input_tokens), 0)::bigint AS i, COALESCE(sum(output_tokens), 0)::bigint AS o FROM ai_calls WHERE at >= date_trunc('month', now() AT TIME ZONE 'America/New_York') AT TIME ZONE 'America/New_York'");
  return estimateCents(s, Number(rows[0].i), Number(rows[0].o));
}

const today = "(now() AT TIME ZONE 'America/New_York')::date";

/**
 * Reserve one use for `key` and for the studio, atomically: each counter only
 * goes up while it's under its cap, in one statement, inside one transaction.
 * Returns null when reserved, or why not.
 */
export async function reserve(key: string, perKeyCap: number, s: AiSettings): Promise<string | null> {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    const mine = await c.query(
      `INSERT INTO ai_usage_day (key, day, used) VALUES ($1, ${today}, 1) ON CONFLICT (key, day) DO UPDATE SET used = ai_usage_day.used + 1 WHERE ai_usage_day.used < $2 RETURNING used`, [key, perKeyCap]);
    if (!mine.rows.length) { await c.query("ROLLBACK"); return `That's today's ${perKeyCap} questions. More tomorrow.`; }
    const all = await c.query(
      `INSERT INTO ai_usage_day (key, day, used) VALUES ('global', ${today}, 1) ON CONFLICT (key, day) DO UPDATE SET used = ai_usage_day.used + 1 WHERE ai_usage_day.used < $1 RETURNING used`, [s.globalDailyCap]);
    if (!all.rows.length) { await c.query("ROLLBACK"); return "The studio's questions for today are used up. More tomorrow."; }
    if (s.budgetCents > 0) {
      const spent = await monthCostCents(s, c);
      if (spent !== null && spent >= s.budgetCents) { await c.query("ROLLBACK"); return "This month's AI budget is reached. The owner can raise it in Settings → AI."; }
    }
    await c.query("COMMIT");
    return null;
  } catch (err) {
    await c.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    c.release();
  }
}

/** Give a reservation back (the call failed before the provider answered). */
export async function release(key: string): Promise<void> {
  await pool.query(`UPDATE ai_usage_day SET used = greatest(0, used - 1) WHERE key = ANY($1) AND day = ${today}`, [[key, "global"]])
    .catch((err) => console.error("[ai] couldn't give back a reservation:", err));
}

export async function usedTodayOf(key: string): Promise<number> {
  const { rows } = await pool.query(`SELECT used FROM ai_usage_day WHERE key = $1 AND day = ${today}`, [key]);
  return Number(rows[0]?.used ?? 0);
}

/** The last 30 days of calls by feature, with tokens and estimated cost. */
export async function usageHistory(s: AiSettings): Promise<Array<{ day: string; what: string; calls: number; failed: number; inputTokens: number; outputTokens: number; cents: number | null }>> {
  const { rows } = await pool.query(
    `SELECT to_char((at AT TIME ZONE 'America/New_York')::date, 'YYYY-MM-DD') AS day, split_part(what, ':', 1) AS what, count(*)::int AS calls, count(*) FILTER (WHERE NOT ok)::int AS failed,
            sum(input_tokens)::bigint AS i, sum(output_tokens)::bigint AS o
       FROM ai_calls WHERE at > now() - interval '30 days' GROUP BY 1, 2 ORDER BY 1 DESC, 2`);
  return rows.map((r) => ({ day: String(r.day), what: String(r.what), calls: r.calls, failed: r.failed, inputTokens: Number(r.i), outputTokens: Number(r.o), cents: estimateCents(s, Number(r.i), Number(r.o)) }));
}
