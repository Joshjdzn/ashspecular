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

/**
 * One month's totals, in cents. `status` (Sprint 03 S03-F12) says what kind of
 * number it is:
 * - complete: a finished month with revenue recorded (it can really be zero);
 * - missing: a finished month with no revenue recorded at all — unknown, not zero;
 * - incomplete: the current month, still being reported;
 * - estimated: filled in from a model, never from the books.
 * Older callers that don't set it are treated as complete.
 */
export interface MonthTotal { month: string; revenue: number; expenses: number; status?: "complete" | "missing" | "incomplete" | "estimated" }

const complete = (m: MonthTotal) => (m.status ?? "complete") === "complete";
const monthIndex = (ym: string) => Number(ym.slice(0, 4)) * 12 + Number(ym.slice(5, 7)) - 1;

/**
 * Compound monthly growth between the first and last complete months with
 * revenue within the last `window` calendar months, over the calendar months
 * that actually passed between them (S03-F12: not the number of months that
 * happened to be recorded). Null with fewer than three usable months, a span
 * under two months, or a zero start — a rate from nothing means nothing.
 */
export function monthlyGrowth(history: MonthTotal[], window = 6): number | null {
  const lastComplete = [...history].reverse().find(complete);
  if (!lastComplete) return null;
  const from = monthIndex(lastComplete.month) - (window - 1);
  const h = history.filter((m) => complete(m) && m.revenue > 0 && monthIndex(m.month) >= from);
  if (h.length < 3) return null;
  const first = h[0]!, last = h[h.length - 1]!;
  const periods = monthIndex(last.month) - monthIndex(first.month);
  if (periods < 2) return null;
  const g = Math.pow(last.revenue / first.revenue, 1 / periods) - 1;
  return Number.isFinite(g) ? g : null;
}

export interface GrowthModel { id: "compound" | "trend" | "median"; label: string; growth: number | null; how: string }

/**
 * Three ways of reading the same history (S03-F12), each saying how it was
 * worked out, so no single number is mistaken for a fact:
 * - compound: first to last complete month, over the months elapsed;
 * - trend: a straight line through every complete month (least squares),
 *   as a rate on the latest month;
 * - median: the typical month-on-month change, only between consecutive complete months.
 */
export function growthModels(history: MonthTotal[], window = 6): GrowthModel[] {
  const lastComplete = [...history].reverse().find(complete);
  const from = lastComplete ? monthIndex(lastComplete.month) - (window - 1) : 0;
  const h = history.filter((m) => complete(m) && monthIndex(m.month) >= from);
  let trend: number | null = null;
  if (h.length >= 3) {
    const xs = h.map((m) => monthIndex(m.month)), ys = h.map((m) => m.revenue);
    const mx = xs.reduce((a, b) => a + b, 0) / xs.length, my = ys.reduce((a, b) => a + b, 0) / ys.length;
    const slope = xs.reduce((n, x, i) => n + (x - mx) * (ys[i]! - my), 0) / Math.max(1e-9, xs.reduce((n, x) => n + (x - mx) ** 2, 0));
    const fitted = my + slope * (xs[xs.length - 1]! - mx);
    trend = fitted > 0 ? slope / fitted : null;
  }
  const mom: number[] = [];
  for (let i = 1; i < h.length; i++) if (monthIndex(h[i]!.month) - monthIndex(h[i - 1]!.month) === 1 && h[i - 1]!.revenue > 0) mom.push(h[i]!.revenue / h[i - 1]!.revenue - 1);
  const sorted = [...mom].sort((a, b) => a - b);
  const median = sorted.length >= 2 ? (sorted.length % 2 ? sorted[(sorted.length - 1) / 2]! : (sorted[sorted.length / 2 - 1]! + sorted[sorted.length / 2]!) / 2) : null;
  const missing = history.filter((m) => m.status === "missing").length;
  const note = missing ? ` ${missing} month${missing === 1 ? " has" : "s have"} no revenue recorded and ${missing === 1 ? "is" : "are"} left out, not counted as zero.` : "";
  return [
    { id: "compound", label: "Compound", growth: monthlyGrowth(history, window), how: `First to last complete month in the last ${window}, over the months that passed.${note}` },
    { id: "trend", label: "Trend line", growth: trend, how: `A straight line through the complete months in the last ${window}, as a rate on the latest month.${note}` },
    { id: "median", label: "Typical month", growth: median, how: `The middle month-on-month change between back-to-back complete months (${mom.length} pair${mom.length === 1 ? "" : "s"}).${note}` },
  ];
}

/** Conservative, expected and optimistic rates from the models: the lowest, the middle and the highest that exist. */
export function scenarioRates(models: GrowthModel[]): { conservative: number; expected: number; optimistic: number } | null {
  const g = models.map((m) => m.growth).filter((x): x is number => x !== null).sort((a, b) => a - b);
  if (!g.length) return null;
  return { conservative: g[0]!, expected: g[Math.floor((g.length - 1) / 2)]!, optimistic: g[g.length - 1]! };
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

/** Expenses ÷ revenue over recent complete months only: a month with nothing recorded isn't a month with no costs. */
export const costRatioOf = (history: MonthTotal[], window = 6) => {
  const h = history.filter(complete).slice(-window);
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
