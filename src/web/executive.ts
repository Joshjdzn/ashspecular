/**
 * The Executive Command Centre's numbers and decisions. Everything comes from
 * the board's own records and calculations (the production plan, finance
 * facts, the job runner, publication reviews); nothing is invented, and a
 * metric without enough data says so instead of showing a number.
 *
 * It answers: how healthy is the business, what is at risk, what needs the
 * owner, what runs by itself, and which decisions matter most right now.
 * My Day answers "what do I do next"; this page describes the company.
 */
import { CATEGORIES, CHANNELS } from "../catalog.js";
import type { Permission } from "../auth/permissions.js";
import { pool } from "../db/pool.js";
import { loadFacts } from "../db/finance.js";
import { narrationCounts } from "../db/narration.js";
import { listReviewQueue } from "../db/publications.js";
import { jobStatuses } from "../jobs/runner.js";
import { monthsEnding } from "../finance/money.js";
import { pnl, reportingMonth } from "../finance/metrics.js";
import { ORG_TZ, dateIn, shiftDate } from "../parse/derive.js";
import { voStage, voApproved, voDelivered } from "../narration/status.js";
import { productionView } from "./productiondata.js";
import { dayName, type ProductionPlan } from "./production.js";

export interface FinanceSummary {
  month: string;
  revenue: number;
  expenses: number;
  profit: number;
  margin: number | null;
  unpaid: number;
  cashOut: number;
  previous: { month: string; revenue: number; profit: number } | null;
  trend: Array<{ month: string; revenue: number; expenses: number }>;
  basis: string;
  /** Revenue YouTube Analytics estimates for the same month, when connected: an estimate, not recorded income. */
  estimatedRevenue: number | null;
}

export type PipelineState = "confirmed" | "healthy" | "at-risk" | "blocked" | "unknown";

export interface CategoryHealth {
  id: string;
  label: string;
  colour: string;
  expected: number;
  counts: Record<PipelineState, number>;
  unassigned: number;
  missingScript: number;
  missingVo: number;
  editorWaiting: number;
  batchesBehind: number;
  link: string;
}

export interface Decision {
  /** The permission needed to see this item (derived from its source when not set): S03-F06. */
  needs?: Permission;
  kind: "decision" | "info";
  tone: "late" | "warn" | "ok" | "block";
  title: string;
  why: string;
  source: string;
  deadline: string | null;
  confidence: "certain" | "calculated" | "estimated";
  impact: string;
  actions: Array<{ label: string; href: string }>;
  rank: number;
}

export interface Executive {
  today: string;
  finance: FinanceSummary | null;
  financeHidden: boolean;
  health: CategoryHealth[];
  decisions: Decision[];
  automation: { ok: number; failing: number; paused: number; neverRun: number; names: string[] };
  production: { activeChannels: number; upcoming7: number; overdue: number; onTime: { hit: number; total: number } | null; coveredDays: number | null };
}

/** The finance block: recorded figures for the reporting month (the latest with income entered). */
export async function financeSummary(today: string): Promise<FinanceSummary | null> {
  const current = today.slice(0, 7);
  const months = monthsEnding(current, 13);
  const facts = await loadFacts(months, ORG_TZ);
  if (!facts.income.length && !facts.expenses.length) return null;
  const month = reportingMonth(facts, current);
  const all = { all: true } as const;
  const p = pnl(facts, [month], all);
  const prevMonth = months[months.indexOf(month) - 1];
  const prev = prevMonth ? pnl(facts, [prevMonth], all) : null;
  const trend = months.slice(-6).map((m) => {
    const x = pnl(facts, [m], all);
    return { month: m, revenue: x.revenue, expenses: x.expenses };
  });
  const est = await pool.query(
    `SELECT sum(revenue)::float AS r FROM network_analytics_days WHERE to_char(day, 'YYYY-MM') = $1`,
    [month],
  ).catch(() => ({ rows: [] as Array<{ r: number | null }> }));
  return {
    month, revenue: p.revenue, expenses: p.expenses, profit: p.profit, margin: p.margin, unpaid: p.unpaid, cashOut: p.cashOut,
    previous: prev && prevMonth ? { month: prevMonth, revenue: prev.revenue, profit: prev.profit } : null,
    trend,
    basis: "Recorded in Finance (income entered, expenses by their date). Profit is accounting profit, not cash; owner distributions aren't business revenue.",
    estimatedRevenue: est.rows[0]?.r ? Math.round(Number(est.rows[0].r) * 100) : null,
  };
}

interface RecordRow {
  id: string;
  category: string;
  channel: string | null;
  air: string | null;
  status: string;
  uploaded: boolean;
  no_script: boolean;
  vo_owner: string | null;
  vo_state: string | null;
  editor: string | null;
  vo_due: Date | null;
  batch_no: number | null;
  batch_target: number | null;
  batch_done: number;
  paused: boolean;
}

/** One record's place in its pipeline, from what the board knows. */
export function pipelineState(r: { uploaded: boolean; air: string | null; noScript: boolean; stage: ReturnType<typeof voStage>; editor: string | null; voDue: Date | null; isBatch: boolean; batchShort: boolean }, today: string, now: Date): PipelineState {
  if (r.uploaded) return "confirmed";
  if (!r.air) return "unknown";
  if (r.isBatch) return r.air < today && r.batchShort ? "at-risk" : "healthy";
  const daysLeft = Math.round((Date.parse(`${r.air}T12:00:00Z`) - Date.parse(`${today}T12:00:00Z`)) / 86_400_000);
  if (r.noScript && daysLeft <= 8) return "blocked";
  if (!voDelivered(r.stage) && r.voDue && r.voDue < now) return "at-risk";
  if (voApproved(r.stage) && !r.editor && daysLeft <= 6) return "at-risk";
  if (r.air < today) return "at-risk";
  return "healthy";
}

export async function categoryHealth(plan: ProductionPlan | null, today: string, now: Date): Promise<CategoryHealth[]> {
  const from = shiftDate(today, -1);
  const to = shiftDate(today, 14);
  const { rows } = await pool.query<RecordRow>(
    `SELECT r.id, r.category, r.channel, to_char(r.air_date, 'YYYY-MM-DD') AS air, r.status, r.uploaded_at IS NOT NULL AS uploaded,
            r.no_script_at IS NOT NULL AS no_script, CASE WHEN a.record_id IS NOT NULL AND (a.narrator_id IS NOT NULL OR a.override = 'delegated') THEN 'narrator' ELSE 'owner' END AS vo_owner,
            a.state AS vo_state, e.editor, r.vo_due, r.batch_no, r.batch_target, r.batch_done, r.paused_at IS NOT NULL AS paused
       FROM records r LEFT JOIN vo_assignments a ON a.record_id = r.id LEFT JOIN edit_assignments e ON e.record_id = r.id
      WHERE r.air_date BETWEEN $1::date AND $2::date AND r.status <> 'removed' AND r.kind IN ('assignment', 'batch')`,
    [from, to],
  );
  const slotsByCat = new Map<string, number>();
  for (const c of plan?.channels ?? []) {
    const cat = CHANNELS.find((x) => x.name === c.channel)?.category;
    if (!cat) continue;
    slotsByCat.set(cat, (slotsByCat.get(cat) ?? 0) + c.slots.filter((s) => s.date <= to).length);
  }
  return CATEGORIES.map((cat) => {
    const mine = rows.filter((r) => r.category === cat.id && !r.paused);
    const counts: Record<PipelineState, number> = { confirmed: 0, healthy: 0, "at-risk": 0, blocked: 0, unknown: 0 };
    let missingScript = 0, missingVo = 0, editorWaiting = 0, batchesBehind = 0;
    for (const r of mine) {
      const stage = voStage({ status: r.status, voOwner: r.vo_owner, voState: r.vo_state });
      const isBatch = r.batch_no !== null;
      const batchShort = isBatch && (r.batch_target ?? 0) > r.batch_done;
      const st = pipelineState({ uploaded: r.uploaded, air: r.air, noScript: r.no_script, stage, editor: r.editor, voDue: r.vo_due, isBatch, batchShort }, today, now);
      counts[st]++;
      if (!r.uploaded && !isBatch) {
        if (r.no_script) missingScript++;
        if (!voDelivered(stage) && r.vo_due && r.vo_due < now) missingVo++;
        if (voApproved(stage) && !r.editor) editorWaiting++;
      }
      if (isBatch && r.air && r.air < today && batchShort) batchesBehind++;
    }
    return { id: cat.id, label: cat.label, colour: cat.color, expected: mine.length, counts, unassigned: slotsByCat.get(cat.id) ?? 0, missingScript, missingVo, editorWaiting, batchesBehind, link: `/category/${cat.id}` };
  });
}

const rankOf = (h: string) => (h === "overdue" ? 0 : h === "now" ? 1 : h === "soon" ? 2 : 3);

/** Which permission each decision's source needs: nobody sees an item from a module they can't open (S03-F06). */
const NEEDS: Array<[RegExp, Permission]> = [
  [/^Publication reconciliation/, "publications.review"], [/^Narration/, "narration.manage"], [/^Automation Centre/, "automation.manage"],
  [/^Integrations/, "integrations.manage"], [/^Invoices/, "finance.view"], [/^(Deliverables|Scheduling|Production plan|Automation rules)/, "production.view"],
];
export const needsOf = (d: Pick<Decision, "needs" | "source">): Permission => d.needs ?? NEEDS.find(([r]) => r.test(d.source))?.[1] ?? "production.view";
export const visibleTo = (p: { permissions: ReadonlySet<string> }) => (d: Pick<Decision, "needs" | "source">) => p.permissions.has(needsOf(d));

/** Decisions from the production plan, reviews, narration and automation — each with why, source and next steps. */
export async function decisions(plan: ProductionPlan | null, today: string): Promise<Decision[]> {
  const out: Decision[] = [];
  for (const q of (plan?.queue ?? []).filter((x) => x.health === "overdue" || x.health === "now").slice(0, 12)) {
    const tone = q.health === "overdue" ? "late" : "warn";
    if (q.kind === "slot") {
      out.push({ kind: "decision", tone, title: `Assign a script: ${q.channel} · ${dayName(q.date)}`, why: q.reasons[0] ?? "An upload day with nothing on it.", source: "Production plan (cadence, lead time, margin)", deadline: q.latest,
        confidence: q.estimates.length ? "estimated" : "calculated", impact: `Without it, ${q.channel} misses the ${dayName(q.date)} upload.`, actions: [{ label: "Assign script", href: `/assign?channel=${encodeURIComponent(q.channel)}&date=${q.date}` }, { label: "Why", href: "/production#how" }], rank: rankOf(q.health) * 10 });
    } else if (q.kind === "risk") {
      out.push({ kind: "decision", tone: q.issues.includes("No script") ? "block" : tone, title: `${q.issues.join(" · ")}: ${q.title}`, why: q.reasons[0] ?? "", source: "Production plan (risks on scheduled videos)", deadline: q.by,
        confidence: "calculated", impact: `Airs ${dayName(q.airDate)} on ${q.channel}.`, actions: [{ label: "Open", href: `/r/${q.id}` }], rank: rankOf(q.health) * 10 + 1 });
    } else {
      out.push({ kind: "decision", tone, title: `Give to an editor: ${q.title}`, why: q.reasons[0] ?? "", source: "Production plan (editor schedule: 6 days before upload)", deadline: q.by,
        confidence: "calculated", impact: `Airs ${dayName(q.airDate)} on ${q.channel}.`, actions: [{ label: "Assign video", href: `/my-day#assign` }, { label: "Open", href: `/r/${q.id}` }], rank: rankOf(q.health) * 10 + 2 });
    }
  }
  const reviews = await listReviewQueue(10).catch(() => []);
  for (const m of reviews) {
    out.push({ kind: "decision", tone: "warn", title: `Check an upload match: ${m.title ?? m.code ?? `video ${m.recordId}`}`, why: m.evidence.reasons?.[0] ?? "The posting check couldn't tie an upload to this video with confidence.", source: `Publication reconciliation (${m.source})`, deadline: m.air ?? null,
      confidence: "certain", impact: "Until decided it's neither marked uploaded nor pushed as missed.", actions: [{ label: "Review", href: "/publications" }], rank: 5 });
  }
  const n = await narrationCounts().catch(() => null);
  if (n?.review) out.push({ kind: "decision", tone: "warn", title: `${n.review} submitted VO${n.review === 1 ? "" : "s"} to review`, why: "Narrators delivered; approval makes them ready to cut (and records their expense).", source: "Narration", deadline: null, confidence: "certain", impact: "Editors on the 'approved' policy wait for this.", actions: [{ label: "Review VOs", href: "/narration" }], rank: 6 });
  if (n?.late) out.push({ kind: "decision", tone: "late", title: `${n.late} narrator VO${n.late === 1 ? " is" : "s are"} late`, why: "Past their VO due time and not delivered.", source: "Narration", deadline: today, confidence: "certain", impact: "Delays the edit and the upload.", actions: [{ label: "Narration", href: "/narration" }], rank: 4 });
  const jobs = await jobStatuses().catch(() => []);
  for (const j of jobs.filter((x) => x.failures >= x.alertAfter)) {
    out.push({ kind: "decision", tone: "late", title: `Automation failing: ${j.def.label}`, why: j.lastError ?? "Failed its last runs.", source: "Automation Centre", deadline: null, confidence: "certain", impact: j.def.purpose, actions: [{ label: "Inspect", href: `/automation#${j.def.name}` }], rank: 3 });
  }
  // Deliverables and scheduling (Sprint 02): reviews waiting, extension requests, clashes.
  const { deliverableItems } = await import("./inbox.js");
  out.push(...(await deliverableItems({ kind: "all" }, today).catch((err) => (console.error("[executive] deliverables failed:", err), []))));
  const { rows: broken } = await pool.query("SELECT channel, error FROM youtube_channels WHERE error IS NOT NULL ORDER BY channel LIMIT 5").catch(() => ({ rows: [] as Array<{ channel: string; error: string }> }));
  for (const b of broken) out.push({ kind: "info", tone: "warn", title: `YouTube can't read ${b.channel}`, why: String(b.error).slice(0, 160), source: "Integrations (YouTube)", deadline: null, confidence: "certain", impact: "Its posting check waits and its uploads go stale.", actions: [{ label: "Integrations", href: "/integrations" }], rank: 7 });
  return out.sort((a, b) => a.rank - b.rank);
}

export async function executive(now: Date, opts: { finance: boolean }): Promise<Executive> {
  const today = dateIn(ORG_TZ, now);
  const view = await productionView(now).catch((err) => (console.error("[executive] production plan failed:", err), null));
  const plan = view?.plan ?? null;
  const [finance, health, decs, jobs, prod] = await Promise.all([
    opts.finance ? financeSummary(today).catch((err) => (console.error("[executive] finance failed:", err), null)) : Promise.resolve(null),
    categoryHealth(plan, today, now),
    decisions(plan, today),
    jobStatuses().catch(() => []),
    pool.query(
      `SELECT count(DISTINCT channel) FILTER (WHERE air_date >= $1::date - 30) AS active,
              count(*) FILTER (WHERE air_date BETWEEN $1::date AND $1::date + 6 AND uploaded_at IS NULL) AS upcoming,
              count(*) FILTER (WHERE air_date < $1::date AND uploaded_at IS NULL AND status IN ('open', 'done') AND paused_at IS NULL AND batch_no IS NULL AND air_date >= $1::date - 30) AS overdue,
              count(*) FILTER (WHERE air_date BETWEEN $1::date - 30 AND $1::date - 1 AND batch_no IS NULL AND status <> 'removed') AS due30,
              count(*) FILTER (WHERE air_date BETWEEN $1::date - 30 AND $1::date - 1 AND batch_no IS NULL AND uploaded_at IS NOT NULL AND uploaded_at < (air_date + 1)::timestamp AT TIME ZONE $2) AS ontime30
         FROM records WHERE kind IN ('assignment', 'batch') AND status <> 'removed'`,
      [today, ORG_TZ],
    ),
  ]);
  const p = prod.rows[0];
  return {
    today, finance, financeHidden: !opts.finance, health, decisions: decs,
    automation: { ok: jobs.filter((j) => j.lastStatus === "ok" && !j.paused).length, failing: jobs.filter((j) => j.failures >= j.alertAfter).length, paused: jobs.filter((j) => j.paused).length, neverRun: jobs.filter((j) => !j.lastStartedAt).length, names: jobs.map((j) => j.def.label) },
    production: {
      activeChannels: Number(p.active ?? 0), upcoming7: Number(p.upcoming ?? 0), overdue: Number(p.overdue ?? 0),
      onTime: Number(p.due30) >= 5 ? { hit: Number(p.ontime30), total: Number(p.due30) } : null,
      coveredDays: plan?.channels.length ? Math.min(...plan.channels.map((c) => c.covered)) : null,
    },
  };
}
