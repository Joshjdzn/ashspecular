/** Growth plan (pages/growth.ts): forecast, goal and simulation. Under /finance, so Finance access only. */
import type { FastifyInstance } from "fastify";
import { hasDatabase } from "../../config.js";
import { audit } from "../../db/audit.js";
import { loadFacts } from "../../db/finance.js";
import { pool } from "../../db/pool.js";
import { costRatioOf, forecast, goalMonth, goalOf, monthlyGrowth, monthsToGoal, requiredGrowth, simInputOf, simulate, type MonthTotal } from "../../finance/forecast.js";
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
    if (hasDatabase) {
      const probe = await loadFacts(monthsEnding(current, 13), ORG_TZ);
      // The last month with income is the last complete one; the current month is never counted as complete.
      const last = reportingMonth(probe, addMonths(current, -1));
      history = monthsEnding(last, 12).map((m) => { const p = pnl(probe, [m], { all: true }); return { month: m, revenue: p.revenue, expenses: p.expenses }; });
      while (history.length && history[0]!.revenue === 0 && history[0]!.expenses === 0) history.shift();
      goal = await revenueGoal();
    }
    const last = history[history.length - 1];
    const g = monthlyGrowth(history);
    const ratio = costRatioOf(history);
    const months = last ? monthsToGoal(last.revenue, goal, g) : null;
    const sim = simInputOf(request.query as Record<string, unknown>);
    const changed = Object.keys(request.query).some((k) => k in sim);
    const simulated = last && changed ? simulate(last, g ?? 0, ratio, sim) : null;
    return reply.type("text/html").send(renderGrowth(await shell("growth"), {
      history, goal, growth: g, costRatio: ratio, months,
      goalMonth: last && months ? addMonths(last.month, months) : null,
      required12: last ? requiredGrowth(last.revenue, goal, 12) : null,
      required24: last ? requiredGrowth(last.revenue, goal, 24) : null,
      forecast: last ? forecast(last, 24, g ?? 0, ratio) : [],
      sim, simulated, simGoalMonth: simulated ? goalMonth(simulated, goal) : null,
      canEdit: Boolean(request.principal?.permissions.has("finance.edit")),
      msg: formText(request.query.msg).slice(0, 200),
    }));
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
