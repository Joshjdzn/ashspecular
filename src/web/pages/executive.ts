/**
 * Executive Overview: the company at a glance — business figures (recorded
 * vs estimated, labelled), production health per category, the priority
 * inbox of decisions with their reasons, and what runs by itself.
 * Every number links to the records behind it; charts carry text and tables.
 */
import { fmtMoney } from "../../finance/money.js";
import { usDate } from "../../parse/derive.js";
import { esc } from "../html.js";
import { layout, pageHeader, type Shell } from "../page.js";
import type { Decision, Executive, PipelineState } from "../executive.js";

const STATE_LABEL: Record<PipelineState, string> = { confirmed: "Confirmed up", healthy: "On track", "at-risk": "At risk", blocked: "Blocked", unknown: "Not enough data" };
const STATE_COLOUR: Record<PipelineState, string> = { confirmed: "#56C990", healthy: "#4A5CD4", "at-risk": "#EE9A55", blocked: "#C86BD8", unknown: "#4A4C58" };
const ORDER: PipelineState[] = ["confirmed", "healthy", "at-risk", "blocked", "unknown"];
const monthLabel = (m: string) => new Intl.DateTimeFormat("en-US", { month: "short", year: "numeric", timeZone: "UTC" }).format(new Date(`${m}-15T12:00:00Z`));

function financeBlock(x: Executive): string {
  if (x.financeHidden) return "";
  const f = x.finance;
  if (!f) return `<section class="panel"><h2>Business</h2><div class="empty">No finance entries yet, so no revenue or profit to show. They appear once income and expenses are entered in Finance.</div></section>`;
  const delta = f.previous ? f.revenue - f.previous.revenue : null;
  const max = Math.max(1, ...f.trend.map((t) => Math.max(t.revenue, t.expenses)));
  const w = 44, gap = 18, h = 110;
  const bars = f.trend.map((t, i) => {
    const x = i * (w * 2 + gap);
    const rh = Math.round((t.revenue / max) * h), eh = Math.round((t.expenses / max) * h);
    return `<g><title>${esc(monthLabel(t.month))}: revenue ${esc(fmtMoney(t.revenue))}, expenses ${esc(fmtMoney(t.expenses))}</title>
      <rect x="${x}" y="${h - rh}" width="${w}" height="${rh}" rx="4" fill="#56C990"/><rect x="${x + w + 2}" y="${h - eh}" width="${w}" height="${eh}" rx="4" fill="#EE9A55"/>
      <text x="${x + w}" y="${h + 16}" text-anchor="middle" fill="#94949E" font-size="11">${esc(monthLabel(t.month).split(" ")[0])}</text></g>`;
  }).join("");
  return `<section class="panel" aria-labelledby="biz-h">
    <h2 id="biz-h">Business · ${esc(monthLabel(f.month))}</h2>
    <div class="kpis">
      <a class="kpi" href="/finance?month=${esc(f.month)}"><span class="k">Revenue (recorded)</span><span class="v">${esc(fmtMoney(f.revenue))}</span><span class="d">${delta === null ? "" : `${delta >= 0 ? "▲" : "▼"} ${esc(fmtMoney(Math.abs(delta)))} vs ${esc(monthLabel(f.previous!.month))}`}</span></a>
      <a class="kpi" href="/finance/reports?month=${esc(f.month)}"><span class="k">Expenses</span><span class="v">${esc(fmtMoney(f.expenses))}</span><span class="d">${f.unpaid ? `${esc(fmtMoney(f.unpaid))} unpaid` : "all paid"}</span></a>
      <a class="kpi" href="/finance/reports?month=${esc(f.month)}"><span class="k">Profit (accounting)</span><span class="v">${esc(fmtMoney(f.profit))}</span><span class="d">${f.margin === null ? "margin: no revenue" : `${Math.round(f.margin * 100)}% margin`}</span></a>
      ${f.estimatedRevenue !== null ? `<a class="kpi est" href="/network"><span class="k">YouTube Analytics</span><span class="v">${esc(fmtMoney(f.estimatedRevenue))}</span><span class="d">Google's estimate for the month — not recorded income</span></a>` : ""}
    </div>
    <figure class="chartfig" aria-describedby="biz-cap">
      <svg viewBox="0 0 ${f.trend.length * (w * 2 + gap)} ${h + 22}" width="100%" height="150" role="img" aria-label="Revenue and expenses, last six months">${bars}</svg>
      <figcaption id="biz-cap" class="legend-row"><span style="--c:#56C990">Revenue</span><span style="--c:#EE9A55">Expenses</span></figcaption>
    </figure>
    <details><summary class="sub">The numbers as a table</summary><div class="tablewrap"><table class="tbl"><thead><tr><th>Month</th><th>Revenue</th><th>Expenses</th></tr></thead><tbody>${f.trend.map((t) => `<tr><td>${esc(monthLabel(t.month))}</td><td>${esc(fmtMoney(t.revenue))}</td><td>${esc(fmtMoney(t.expenses))}</td></tr>`).join("")}</tbody></table></div></details>
    <p class="hint">${esc(f.basis)}</p>
  </section>`;
}

function healthBlock(x: Executive): string {
  const rows = x.health.filter((c) => c.expected || c.unassigned);
  if (!rows.length) return `<section class="panel"><h2>Production health</h2><div class="empty">Nothing scheduled in the next two weeks.</div></section>`;
  return `<section class="panel" aria-labelledby="ph-h">
    <h2 id="ph-h">Production health <span class="sub">yesterday → two weeks out</span></h2>
    <div class="health">${rows.map((c) => {
      const total = Math.max(1, ORDER.reduce((n, s) => n + c.counts[s], 0));
      const summary = ORDER.filter((s) => c.counts[s]).map((s) => `${c.counts[s]} ${STATE_LABEL[s].toLowerCase()}`).join(", ");
      return `<a class="hrow" href="${esc(c.link)}" aria-label="${esc(c.label)}: ${esc(summary || "nothing scheduled")}${c.unassigned ? `, ${c.unassigned} upload slots unassigned` : ""}">
        <span class="lbl">${esc(c.label)}</span>
        <span class="bar">${ORDER.filter((s) => c.counts[s]).map((s) => `<i style="width:${(c.counts[s] / total) * 100}%;background:${STATE_COLOUR[s]}" title="${esc(STATE_LABEL[s])}: ${c.counts[s]}"></i>`).join("")}</span>
        <span class="num">${c.expected}${c.unassigned ? ` +${c.unassigned}` : ""}</span></a>
        <div class="sub" style="margin:-6px 0 4px 122px">${esc(summary || "—")}${c.unassigned ? ` · ${c.unassigned} empty upload slot${c.unassigned === 1 ? "" : "s"}` : ""}${c.missingScript ? ` · ${c.missingScript} missing script` : ""}${c.missingVo ? ` · ${c.missingVo} VO late` : ""}${c.editorWaiting ? ` · ${c.editorWaiting} waiting for an editor` : ""}${c.batchesBehind ? ` · ${c.batchesBehind} batch${c.batchesBehind === 1 ? "" : "es"} short` : ""}</div>`;
    }).join("")}</div>
    <div class="legend-row">${ORDER.map((s) => `<span style="--c:${STATE_COLOUR[s]}">${STATE_LABEL[s]}</span>`).join("")}</div>
    <p class="hint">Counts are videos and batches scheduled in the window; “+n” are upload days with nothing assigned yet (from each channel's cadence). Paused work isn't counted.</p>
  </section>`;
}

function decisionItem(d: Decision): string {
  return `<li class="${d.tone}">
    <div><div class="t">${esc(d.title)}</div><div class="why">${esc(d.why)}</div>
      <div class="meta">${d.deadline ? `By ${esc(usDate(d.deadline))} · ` : ""}${esc(d.impact)} · <span title="Where this comes from">${esc(d.source)}</span> · ${esc(d.confidence)}</div></div>
    <div class="acts">${d.actions.map((a, i) => `<a class="${i === 0 ? "btn small" : "btn small ghost"}" href="${esc(a.href)}">${esc(a.label)}</a>`).join("")}</div>
  </li>`;
}

export function renderExecutive(shell: Shell, x: Executive): string {
  const decisions = x.decisions.filter((d) => d.kind === "decision");
  const info = x.decisions.filter((d) => d.kind === "info");
  const p = x.production;
  return layout("Executive Overview", shell, `
  ${pageHeader("Executive Overview")}
  <div class="kpis">
    <a class="kpi" href="/uploads"><span class="k">Active channels</span><span class="v">${p.activeChannels}</span><span class="d">with work in the last 30 days</span></a>
    <a class="kpi" href="/calendar"><span class="k">Uploads next 7 days</span><span class="v">${p.upcoming7}</span><span class="d">scheduled, not yet up</span></a>
    <a class="kpi" href="/late"><span class="k">Overdue</span><span class="v">${p.overdue}</span><span class="d">past their day, not confirmed up</span></a>
    <div class="kpi"><span class="k">On time, 30 days</span><span class="v">${p.onTime ? `${Math.round((p.onTime.hit / p.onTime.total) * 100)}%` : "—"}</span><span class="d">${p.onTime ? `${p.onTime.hit} of ${p.onTime.total} up by their day` : "not enough videos yet to say"}</span><span class="basis">Confirmed uploads only; batches excluded.</span></div>
    <a class="kpi" href="/production/control"><span class="k">Thinnest coverage</span><span class="v">${p.coveredDays === null ? "—" : `${p.coveredDays}d`}</span><span class="d">days lined up on the least-covered channel</span></a>
  </div>
  <div class="hqgrid">
    <div>
      <section class="panel" id="decisions" aria-labelledby="dec-h">
        <h2 id="dec-h">Decisions <span class="n">${decisions.length}</span></h2>
        <p class="hint">What needs you, most urgent first — each with why it's here, where it comes from and what to do.</p>
        ${decisions.length ? `<ul class="inbox">${decisions.map(decisionItem).join("")}</ul>` : `<div class="empty">Nothing needs a decision right now.</div>`}
      </section>
      ${info.length ? `<section class="panel"><h2>For your information</h2><ul class="inbox">${info.map(decisionItem).join("")}</ul></section>` : ""}
    </div>
    <div>
      ${healthBlock(x)}
      ${financeBlock(x)}
      <section class="panel" aria-labelledby="auto-h">
        <h2 id="auto-h">Running by itself</h2>
        <p><span class="statusdot ok"></span>${x.automation.ok} healthy · <span class="statusdot late"></span>${x.automation.failing} failing · <span class="statusdot paused"></span>${x.automation.paused} paused${x.automation.neverRun ? ` · ${x.automation.neverRun} not run yet` : ""}</p>
        <p class="hint">Posting checks, narrator assignment, batches, bills, digests and research feeds. <a href="/automation">Automation Centre →</a></p>
      </section>
    </div>
  </div>`);
}
