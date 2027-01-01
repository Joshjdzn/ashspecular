/**
 * Growth planning (Sprint 02 §23, §24, §28): where revenue and profit are
 * heading at the recent pace, what it takes to reach a monthly revenue goal
 * (the studio's is $1M a month), and a simulation of changes (more channels,
 * more uploads, RPM, costs). Pure functions over monthly totals in cents.
 *
 * Every number says how it was worked out. Forecasts are estimates from the
 * board's own history, never promises; a simulation is never saved and
 * changes nothing.
 */
import { addMonths } from "./money.js";

export const GOAL_BOUNDS = { minCents: 100_00, maxCents: 100_000_000_00, fallbackCents: 1_000_000_00 } as const;
export const goalOf = (v: unknown) => {
  const n = Math.round(Number(v));
  return Number.isFinite(n) && n >= GOAL_BOUNDS.minCents && n <= GOAL_BOUNDS.maxCents ? n : GOAL_BOUNDS.fallbackCents;
};

export interface MonthTotal { month: string; revenue: number; expenses: number }

/**
 * Compound monthly growth over the last `window` complete months (from the
 * first to the last of them). Null when there isn't enough history or the
 * start is zero — a rate from nothing means nothing.
 */
export function monthlyGrowth(history: MonthTotal[], window = 6): number | null {
  const h = history.filter((m) => m.revenue > 0).slice(-window);
  if (h.length < 3) return null;
  const first = h[0]!.revenue;
  const last = h[h.length - 1]!.revenue;
  const periods = h.length - 1;
  const g = Math.pow(last / first, 1 / periods) - 1;
  return Number.isFinite(g) ? g : null;
}

/** Months until `from` reaches `goal` growing at `g` a month; null if it never does (g ≤ 0) or it's beyond 20 years. */
export function monthsToGoal(from: number, goal: number, g: number | null): number | null {
  if (from >= goal) return 0;
  if (!g || g <= 0 || from <= 0) return null;
  const n = Math.ceil(Math.log(goal / from) / Math.log(1 + g));
  return n <= 240 ? n : null;
}

/** The monthly growth needed to go from `from` to `goal` in `months`. */
export function requiredGrowth(from: number, goal: number, months: number): number | null {
  if (months <= 0 || from <= 0) return null;
  if (from >= goal) return 0;
  return Math.pow(goal / from, 1 / months) - 1;
}

export interface ForecastMonth { month: string; revenue: number; expenses: number; profit: number }
/**
 * Projects revenue at growth `g` a month and expenses at the recent cost
 * ratio (expenses ÷ revenue over the window), from the month after `last`.
 */
export function forecast(last: MonthTotal, months: number, g: number, costRatio: number): ForecastMonth[] {
  const out: ForecastMonth[] = [];
  let revenue = last.revenue;
  for (let i = 1; i <= months; i++) {
    revenue = Math.round(revenue * (1 + g));
    const expenses = Math.round(revenue * costRatio);
    out.push({ month: addMonths(last.month, i), revenue, expenses, profit: revenue - expenses });
  }
  return out;
}

export const costRatioOf = (history: MonthTotal[], window = 6) => {
  const h = history.slice(-window);
  const r = h.reduce((n, m) => n + m.revenue, 0);
  const e = h.reduce((n, m) => n + m.expenses, 0);
  return r > 0 ? e / r : 0;
};

// ── the simulation studio ───────────────────────────────────────────────────

/** What a simulation can change, each with bounds. */
export const SIM_BOUNDS = {
  newChannels: { min: 0, max: 50 },
  revenuePerNewChannel: { min: 0, max: 100_000_00 }, // cents a month once ramped
  rampMonths: { min: 1, max: 24 },
  rpmChangePct: { min: -90, max: 300 },
  uploadsChangePct: { min: -90, max: 300 },
  costPerNewChannel: { min: 0, max: 100_000_00 },
  costChangePct: { min: -90, max: 300 },
  months: { min: 3, max: 36 },
} as const;
export type SimInput = { -readonly [K in keyof typeof SIM_BOUNDS]: number };

export function simInputOf(q: Record<string, unknown>): SimInput {
  const out = {} as SimInput;
  const defaults: SimInput = { newChannels: 0, revenuePerNewChannel: 0, rampMonths: 6, rpmChangePct: 0, uploadsChangePct: 0, costPerNewChannel: 0, costChangePct: 0, months: 24 };
  for (const k of Object.keys(SIM_BOUNDS) as Array<keyof SimInput>) {
    const n = Number(q[k]);
    const b = SIM_BOUNDS[k];
    out[k] = Number.isFinite(n) && q[k] !== undefined && q[k] !== "" ? Math.min(b.max, Math.max(b.min, Math.round(n))) : defaults[k];
  }
  return out;
}

export interface SimMonth extends ForecastMonth { baseRevenue: number; baseProfit: number }
/**
 * The baseline forecast plus the changes: existing revenue scaled by the RPM
 * and upload changes (uploads assumed to scale revenue one for one — a
 * simplification, said on the page), new channels ramping linearly to their
 * monthly revenue, their running cost from the first month, and existing
 * costs scaled by the cost change.
 */
export function simulate(last: MonthTotal, g: number, costRatio: number, s: SimInput): SimMonth[] {
  const base = forecast(last, s.months, g, costRatio);
  const mult = (1 + s.rpmChangePct / 100) * (1 + s.uploadsChangePct / 100);
  return base.map((b, i) => {
    const ramp = Math.min(1, (i + 1) / s.rampMonths);
    const added = Math.round(s.newChannels * s.revenuePerNewChannel * ramp);
    const revenue = Math.round(b.revenue * mult) + added;
    const expenses = Math.round(b.expenses * (1 + s.costChangePct / 100)) + s.newChannels * s.costPerNewChannel;
    return { month: b.month, revenue, expenses, profit: revenue - expenses, baseRevenue: b.revenue, baseProfit: b.profit };
  });
}

/** The first month a series reaches the goal, or null. */
export const goalMonth = (series: Array<{ month: string; revenue: number }>, goal: number) => series.find((m) => m.revenue >= goal)?.month ?? null;
