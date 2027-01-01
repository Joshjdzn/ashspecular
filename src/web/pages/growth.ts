/**
 * Growth plan (Sprint 02 §23, §24, §28): the last year month by month, the
 * forecast at the recent pace, what reaching the monthly revenue goal takes,
 * and a simulation of changes. Nothing on this page is saved except the goal.
 */
import { SIM_BOUNDS, type ForecastMonth, type MonthTotal, type SimInput, type SimMonth } from "../../finance/forecast.js";
import { fmtMoney } from "../../finance/money.js";
import { esc } from "../html.js";
import { layout, pageHeader, type Shell } from "../page.js";

export interface GrowthView {
  history: MonthTotal[];
  goal: number;
  growth: number | null;
  costRatio: number;
  months: number | null;
  goalMonth: string | null;
  required12: number | null;
  required24: number | null;
  forecast: ForecastMonth[];
  sim: SimInput;
  simulated: SimMonth[] | null;
  simGoalMonth: string | null;
  canEdit: boolean;
  msg: string;
}

const money = (c: number) => fmtMoney(c, { compact: Math.abs(c) >= 100_000_00 });
const pct = (g: number | null) => (g === null ? "—" : `${(g * 100).toFixed(1)}%`);
const monthName = (m: string) => new Date(`${m}-15T12:00:00Z`).toLocaleDateString("en-US", { month: "short", year: "numeric", timeZone: "UTC" });

function bars(rows: Array<{ month: string; revenue: number; profit: number; kind: "actual" | "forecast" | "sim"; base?: number }>, goal: number): string {
  const max = Math.max(goal, ...rows.map((r) => r.revenue), 1);
  return `<div class="tablewrap"><table class="tbl growtbl"><thead><tr><th>Month</th><th class="num">Revenue</th><th class="num">Profit</th><th class="hide-phone" aria-hidden="true"></th></tr></thead><tbody>
    ${rows.map((r) => `<tr class="g-${r.kind}"><td>${esc(monthName(r.month))}${r.kind === "actual" ? "" : ` <span class="sub">${r.kind === "sim" ? "simulated" : "forecast"}</span>`}</td><td class="num">${esc(money(r.revenue))}${r.base !== undefined && r.base !== r.revenue ? `<div class="sub">${esc(fmtMoney(r.revenue - r.base, { sign: true, compact: true }))} vs forecast</div>` : ""}</td><td class="num ${r.profit < 0 ? "neg" : ""}">${esc(money(r.profit))}</td>
      <td class="hide-phone" aria-hidden="true"><div class="gbarw"><span class="gfill" style="width:${Math.max(0.5, (r.revenue / max) * 100).toFixed(1)}%"></span><span class="ggoal" style="left:${((goal / max) * 100).toFixed(1)}%"></span></div></td></tr>`).join("")}
  </tbody></table></div>`;
}

export function renderGrowth(shell: Shell, v: GrowthView): string {
  const last = v.history[v.history.length - 1];
  const field = (k: keyof SimInput, label: string, unit: "count" | "money" | "pct" | "months") => {
    const b = SIM_BOUNDS[k];
    const val = unit === "money" ? v.sim[k] / 100 : v.sim[k];
    return `<label>${esc(label)} <input type="number" name="${k}" value="${val}" min="${unit === "money" ? b.min / 100 : b.min}" max="${unit === "money" ? b.max / 100 : b.max}" step="1">${unit === "pct" ? " %" : ""}</label>`;
  };
  return layout("Growth plan", shell, `${pageHeader("Growth plan", `<a class="clear secondary" href="/finance">Finance</a>`)}
    ${v.msg ? `<p class="flash" role="status">${esc(v.msg)}</p>` : ""}
    ${!last ? `<section class="panel"><div class="empty">Add income in Finance to see a forecast.</div></section>` : `
    <section class="panel"><div class="kpis">
      <div class="kpi"><span class="k">Last full month</span><strong>${esc(money(last.revenue))}</strong><span class="sub">${esc(monthName(last.month))} revenue</span></div>
      <div class="kpi"><span class="k">Recent growth</span><strong>${esc(pct(v.growth))}</strong><span class="sub">a month, compounded over the last ${Math.min(6, v.history.filter((m) => m.revenue > 0).length)} months</span></div>
      <div class="kpi"><span class="k">Goal</span><strong>${esc(money(v.goal))}</strong><span class="sub">a month</span></div>
      <div class="kpi"><span class="k">At this pace</span><strong>${v.months === 0 ? "Reached" : v.goalMonth ? esc(monthName(v.goalMonth)) : "Not in sight"}</strong><span class="sub">${v.months ? `${v.months} months` : v.months === 0 ? "" : v.growth !== null && v.growth <= 0 ? "revenue isn't growing" : "not enough history yet"}</span></div>
    </div>
    <p class="hint">To reach the goal in 12 months revenue needs to grow <strong>${esc(pct(v.required12))}</strong> a month; in 24 months, <strong>${esc(pct(v.required24))}</strong>. Costs in the forecast stay at the recent ${Math.round(v.costRatio * 100)}% of revenue. Estimates from the board's own history, not promises.</p>
    ${v.canEdit ? `<form method="post" action="/finance/plan/goal" class="inline acctform"><label>Monthly revenue goal $ <input type="number" name="goal" min="1" max="100000000" value="${v.goal / 100}"></label><button class="clear secondary">Save goal</button></form>` : ""}
    </section>
    <section class="panel"><h2>The last year and the next</h2>${bars([
      ...v.history.map((h) => ({ month: h.month, revenue: h.revenue, profit: h.revenue - h.expenses, kind: "actual" as const })),
      ...v.forecast.slice(0, 12).map((f) => ({ month: f.month, revenue: f.revenue, profit: f.profit, kind: "forecast" as const })),
    ], v.goal)}<p class="hint">The thin line in each bar is the goal.</p></section>
    <section class="panel" id="simulate"><h2>Simulate a change</h2>
      <form method="get" action="/finance/plan#simulate" class="acctform simform">
        ${field("newChannels", "New channels", "count")}${field("revenuePerNewChannel", "Revenue per new channel, once ramped ($/month)", "money")}${field("rampMonths", "Months to ramp up", "months")}
        ${field("costPerNewChannel", "Cost per new channel ($/month)", "money")}${field("rpmChangePct", "RPM change", "pct")}${field("uploadsChangePct", "Uploads change", "pct")}${field("costChangePct", "Existing costs change", "pct")}${field("months", "Months to show", "months")}
        <button class="btn small">Simulate</button></form>
      ${v.simulated ? `<p class="hint">${v.simGoalMonth ? `With these changes the goal is reached in <strong>${esc(monthName(v.simGoalMonth))}</strong>.` : "With these changes the goal isn't reached in this period."} Uploads are assumed to change revenue one for one; new channels ramp up evenly. Nothing is saved.</p>
        ${bars(v.simulated.map((s) => ({ month: s.month, revenue: s.revenue, profit: s.profit, kind: "sim" as const, base: s.baseRevenue })), v.goal)}` : `<p class="hint">Change any of these and press Simulate to compare with the forecast.</p>`}
    </section>`}`);
}
