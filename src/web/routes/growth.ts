/** Growth plan (pages/growth.ts): forecast, goal and simulation. Under /finance, so Finance access only. */
import type { FastifyInstance } from "fastify";
import { hasDatabase } from "../../config.js";
import { audit } from "../../db/audit.js";
import { loadFacts } from "../../db/finance.js";
import { pool } from "../../db/pool.js";
import { costRatioOf, forecast, goalMonth, goalOf, growthModels, monthlyGrowth, monthsToGoal, scenarioRates, requiredGrowth, simInputOf, simulate, type MonthTotal } from "../../finance/forecast.js";
import { pnl, reportingMonth } from "../../finance/metrics.js";
import { addMonths, monthsEnding } from "../../finance/money.js";
import { ORG_TZ, dateIn } from "../../parse/derive.js";
import { formText } from "../http.js";
import { renderGrowth } from "../pages/growth.js";
import { shell } from "../shell.js";

async function revenueGoal(): Promise<number> {
  const { rows } = await pool.query("SELECT value FROM fin_settings WHERE key = 'revenue_goal'");
  return goalOf(rows[0]?.value);
}

export function registerGrowth(app: FastifyInstance): void {
  app.get<{ Querystring: Record<string, string | undefined> }>("/finance/plan", async (request, reply) => {
    const current = dateIn(ORG_TZ).slice(0, 7);
    let history: MonthTotal[] = [];
    let goal = goalOf(null);
    let scenarios: Array<{ id: number; name: string; inputs: Record<string, number> }> = [];
    if (hasDatabase) {
      const probe = await loadFacts(monthsEnding(current, 13), ORG_TZ);
      // The last month with income is the last complete one; the current month is never counted as complete.
      const last = reportingMonth(probe, addMonths(current, -1));
      // S03-F12: a finished month with no revenue recorded at all is missing (unknown), not zero.
      const recorded = new Set((await pool.query("SELECT DISTINCT to_char(date_trunc('month', period_start), 'YYYY-MM') AS m FROM fin_income WHERE period_start >= $1::date", [`${monthsEnding(last, 12)[0]}-01`])).rows.map((r) => String(r.m)));
      history = monthsEnding(last, 12).map((m) => { const p = pnl(probe, [m], { all: true }); return { month: m, revenue: p.revenue, expenses: p.expenses, status: recorded.has(m) ? "complete" as const : "missing" as const }; });
      while (history.length && history[0]!.revenue === 0 && history[0]!.expenses === 0) history.shift();
      scenarios = (await pool.query("SELECT id, name, inputs FROM fin_scenarios WHERE archived_at IS NULL ORDER BY created_at DESC LIMIT 20")).rows.map((r) => ({ id: Number(r.id), name: String(r.name), inputs: r.inputs as Record<string, number> }));
      goal = await revenueGoal();
    }
    const last = history[history.length - 1];
    const g = monthlyGrowth(history);
    const models = growthModels(history);
    const rates = scenarioRates(models);
    const ratio = costRatioOf(history);
    const months = last ? monthsToGoal(last.revenue, goal, g) : null;
    const sim = simInputOf(request.query as Record<string, unknown>);
    const changed = Object.keys(request.query).some((k) => k in sim);
    const simulated = last && changed ? simulate(last, g ?? 0, ratio, sim) : null;
    return reply.type("text/html").send(renderGrowth(await shell("growth"), {
      history, goal, growth: g, costRatio: ratio, months, models,
      scenarios,
      range: last && rates ? { conservative: monthsToGoal(last.revenue, goal, rates.conservative), expected: monthsToGoal(last.revenue, goal, rates.expected), optimistic: monthsToGoal(last.revenue, goal, rates.optimistic), rates } : null,
      goalMonth: last && months ? addMonths(last.month, months) : null,
      required12: last ? requiredGrowth(last.revenue, goal, 12) : null,
      required24: last ? requiredGrowth(last.revenue, goal, 24) : null,
      forecast: last ? forecast(last, 24, g ?? 0, ratio) : [],
      sim, simulated, simGoalMonth: simulated ? goalMonth(simulated, goal) : null,
      canEdit: Boolean(request.principal?.permissions.has("finance.edit")),
      msg: formText(request.query.msg).slice(0, 200),
    }));
  });

  // A named scenario: the simulation's inputs, nothing else (S03-F12).
  app.post<{ Body: Record<string, string | undefined> }>("/finance/plan/scenarios", async (request, reply) => {
    const name = formText(request.body?.name).slice(0, 80).trim();
    if (!name) return reply.redirect(`/finance/plan?msg=${encodeURIComponent("Name the scenario.")}#simulate`);
    const inputs = simInputOf(request.body as Record<string, unknown>);
    if (hasDatabase) {
      const { rows } = await pool.query("INSERT INTO fin_scenarios (name, inputs, created_by) VALUES ($1, $2, $3) RETURNING id", [name, JSON.stringify(inputs), request.principal?.label ?? "finance"]);
      await audit({ action: "finance.scenario.saved", entityType: "fin_scenario", entityId: Number(rows[0].id), after: { name } });
    }
    return reply.redirect(`/finance/plan?${new URLSearchParams(Object.fromEntries(Object.entries(inputs).map(([k, v]) => [k, String(v)]))).toString()}&msg=${encodeURIComponent(`Saved "${name}". Real records aren't changed.`)}#simulate`);
  });

  app.post<{ Body: { goal?: string } }>("/finance/plan/goal", async (request, reply) => {
    const cents = goalOf(Math.round(Number(request.body?.goal) * 100));
    if (hasDatabase) {
      await pool.query("INSERT INTO fin_settings (key, value) VALUES ('revenue_goal', $1) ON CONFLICT (key) DO UPDATE SET value = $1", [JSON.stringify(cents)]);
      await audit({ action: "finance.revenue_goal.set", entityType: "setting", entityId: "revenue_goal", after: { cents } });
    }
    return reply.redirect(`/finance/plan?msg=${encodeURIComponent("Goal saved.")}`);
  });
}
