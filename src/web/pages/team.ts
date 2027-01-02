/**
 * Team (Sprint 02 §15, §17, §18, §19, §27): knowledge and policies, goals,
 * workforce metrics, internal cases and hiring — one page with tabs. Cases
 * and hiring are for people who manage the team; the metrics describe
 * delivery and decide nothing.
 */
import type { Article, Candidate, Goal, TeamCase } from "../../db/team.js";
import { ORG_TZ, renderIn, usDate } from "../../parse/derive.js";
import { CASE_KINDS, CASE_LABEL, HIRING_LABEL, HIRING_STAGES, goalProgress, hiringMoves, type HiringStage, type PersonMetrics } from "../../team/rules.js";
import { esc, safeUrl } from "../html.js";
import { layout, pageHeader, type Shell } from "../page.js";

export type TeamTab = "knowledge" | "goals" | "metrics" | "cases" | "hiring";
const METRIC_LABEL: Record<string, string> = { monthly_revenue: "Revenue last month ($)", uploads_month: "Uploads this month", deliverables_on_time: "Deliverables on time (%)", shorts_ready: "Shorts ready", manual: "Set by hand" };
const pct = (r: number | null) => (r === null ? "too few yet" : `${Math.round(r * 100)}%`);

export interface TeamView {
  tab: TeamTab;
  tabs: TeamTab[];
  canManage: boolean;
  msg: string;
  articles?: Article[];
  acks?: Map<number, number>;
  accounts?: number;
  goals?: Array<Goal & { value: number | null }>;
  metrics?: Array<PersonMetrics & { name: string }>;
  cases?: TeamCase[];
  candidates?: Candidate[];
  people?: Array<{ id: number; label: string }>;
  edit?: Article | null;
}

const TAB_LABEL: Record<TeamTab, string> = { knowledge: "Knowledge & policies", goals: "Goals", metrics: "Delivery", cases: "Cases", hiring: "Hiring" };

function knowledge(v: TeamView): string {
  const list = v.articles ?? [];
  const e = v.edit;
  return `<section class="panel">${list.length ? `<ul class="plain dlist">${list.map((a) => `<li><details${e?.id === a.id ? " open" : ""}><summary><strong>${esc(a.title)}</strong> <span class="pill">${esc(a.kind)}</span>${a.published ? "" : ` <span class="pill warn">Draft</span>`}${a.audience === "managers" ? ` <span class="pill">Managers</span>` : ""} <span class="sub">v${a.version} · ${esc(renderIn(a.updatedAt, ORG_TZ, "ET"))}</span></summary>
      <div class="kbody">${esc(a.body)}</div>
      ${a.kind === "policy" && a.published ? (a.acked ? `<p class="saved">You've read this version.</p>` : `<form method="post" action="/team/knowledge/${a.id}/ack"><button class="btn small">I've read this</button></form>`) : ""}
      ${v.canManage && a.kind === "policy" ? `<p class="sub">${v.acks?.get(a.id) ?? 0} of ${v.accounts ?? 0} accounts have read this version.</p>` : ""}
      ${v.canManage ? `<a class="linkbtn" href="/team?tab=knowledge&edit=${a.id}#editor">Edit</a>` : ""}</details></li>`).join("")}</ul>` : `<div class="empty">Nothing written yet.</div>`}</section>
    ${v.canManage ? `<section class="panel" id="editor"><h2>${e ? "Edit" : "Write"} an article</h2><form method="post" action="/team/knowledge" class="acctform">
      ${e ? `<input type="hidden" name="id" value="${e.id}">` : ""}
      <label>Title <input name="title" maxlength="160" required value="${esc(e?.title ?? "")}"></label>
      <label>Kind <select name="kind">${["guide", "policy", "template"].map((k) => `<option${e?.kind === k ? " selected" : ""}>${k}</option>`).join("")}</select></label>
      <label>Who reads it <select name="audience"><option value="everyone">Everyone signed in</option><option value="managers"${e?.audience === "managers" ? " selected" : ""}>Managers only</option></select></label>
      <label>Text <textarea name="body" rows="10" maxlength="20000">${esc(e?.body ?? "")}</textarea></label>
      <label><input type="checkbox" name="published" value="1"${e?.published ? " checked" : ""}> Published</label>
      <button class="btn small">Save</button></form><p class="hint">Every change to the text is kept as a new version. A changed policy asks everyone to read it again.</p></section>` : ""}`;
}

function goals(v: TeamView): string {
  const list = v.goals ?? [];
  return `<section class="panel">${list.length ? `<ul class="plain dlist">${list.map((g) => { const p = goalProgress(g.value, g.target); return `<li><strong>${esc(g.title)}</strong> ${g.status !== "active" ? `<span class="pill">${esc(g.status)}</span>` : ""}
      <div class="meter" role="img" aria-label="${p ?? 0}% of the target"><span style="width:${p ?? 0}%"></span></div>
      <div class="sub">${esc(METRIC_LABEL[g.metric] ?? g.metric)}: ${g.value === null ? "no value yet" : esc(String(g.value))} of ${esc(String(g.target))}${g.dueDate ? ` · by ${esc(usDate(g.dueDate))}` : ""}${g.owner ? ` · ${esc(g.owner)}` : ""}</div>
      ${v.canManage && g.status === "active" ? `<div class="ib-acts">${g.metric === "manual" ? `<form method="post" action="/team/goals/${g.id}" class="inline"><label class="sr" for="gv${g.id}">Value</label><input id="gv${g.id}" type="number" name="value" step="any" min="0" value="${g.manualValue ?? ""}" style="width:7em"><button class="linkbtn">Update</button></form>` : ""}
        <form method="post" action="/team/goals/${g.id}" class="inline"><input type="hidden" name="status" value="done"><button class="linkbtn">Done</button></form><form method="post" action="/team/goals/${g.id}" class="inline"><input type="hidden" name="status" value="dropped"><button class="linkbtn">Drop</button></form></div>` : ""}</li>`; }).join("")}</ul>` : `<div class="empty">No goals yet.</div>`}</section>
    ${v.canManage ? `<section class="panel"><h2>Set a goal</h2><form method="post" action="/team/goals" class="acctform">
      <label>Goal <input name="title" maxlength="160" required placeholder="e.g. $1M a month"></label>
      <label>Measured by <select name="metric">${Object.entries(METRIC_LABEL).map(([k, l]) => `<option value="${k}">${esc(l)}</option>`).join("")}</select></label>
      <label>Target <input type="number" name="target" min="0" step="any" required></label><label>By <input type="date" name="due"></label><label>Owner <input name="owner" maxlength="80"></label>
      <button class="btn small">Add</button></form><p class="hint">Automatic measures update themselves from the board.</p></section>` : ""}`;
}

function metrics(v: TeamView): string {
  const list = v.metrics ?? [];
  return `<section class="panel"><p class="hint">From deliverables over the last 90 days. On time = first version handed in by the deadline; first pass = approved without changes. Rates need at least three finished pieces. These describe delivery, to help plan and support; they never trigger anything about anyone.</p>
    ${list.length ? `<div class="tablewrap"><table class="tbl"><thead><tr><th>Person</th><th class="num">Finished</th><th class="num">On time</th><th class="num">First pass</th><th class="num hide-phone">Versions</th><th class="num">Open</th><th class="num">Late now</th></tr></thead><tbody>
      ${list.map((m) => `<tr><td>${esc(m.name)}</td><td class="num">${m.finished}</td><td class="num">${esc(pct(m.onTimeRate))}</td><td class="num">${esc(pct(m.firstPassRate))}</td><td class="num hide-phone">${m.avgVersions ?? "—"}</td><td class="num">${m.open}</td><td class="num">${m.late || "—"}</td></tr>`).join("")}</tbody></table></div>` : `<div class="empty">No assigned deliverables yet.</div>`}</section>`;
}

function cases(v: TeamView): string {
  const list = v.cases ?? [];
  return `<section class="panel"><p class="hint">A private record of concerns and support: what happened, what was agreed. Only people who manage the team see this. Nothing here issues a strike, suspends anyone, ends a contract or changes pay — any such decision is made and carried out by a person, outside the board, and can be noted here.</p>
    ${list.length ? `<ul class="plain dlist">${list.map((c) => `<li><details><summary><strong>${esc(CASE_LABEL[c.kind as keyof typeof CASE_LABEL] ?? c.kind)}</strong>${c.person ? ` · ${esc(c.person)}` : ""} · ${c.status === "open" ? `<span class="pill warn">Open</span>` : `<span class="pill">${esc(c.status)}</span>`} <span class="sub">${esc(usDate(c.openedAt.toISOString().slice(0, 10)))}</span></summary>
      <p>${esc(c.summary)}</p>${c.notes.map((n) => `<blockquote>${esc(n.note)}<div class="sub">${esc(n.by)} · ${esc(renderIn(n.at, ORG_TZ, "ET"))}</div></blockquote>`).join("")}
      ${c.outcome ? `<p><strong>Outcome:</strong> ${esc(c.outcome)}</p>` : ""}
      ${c.status === "open" ? `<form method="post" action="/team/cases/${c.id}/note" class="acctform"><label>Add a note <textarea name="note" rows="2" maxlength="4000" required></textarea></label><button class="clear secondary">Add</button></form>
        <form method="post" action="/team/cases/${c.id}/close" class="acctform"><label>Outcome <input name="outcome" maxlength="1000" required></label><select name="status" aria-label="Close as"><option value="resolved">Resolved</option><option value="withdrawn">Withdrawn</option></select><button class="clear secondary">Close</button></form>` : ""}</details></li>`).join("")}</ul>` : `<div class="empty">No cases.</div>`}</section>
    <section class="panel"><h2>Open a case</h2><form method="post" action="/team/cases" class="acctform">
      <label>About <select name="person"><option value="">No one in particular</option>${(v.people ?? []).map((p) => `<option value="${p.id}">${esc(p.label)}</option>`).join("")}</select></label>
      <label>Kind <select name="kind">${CASE_KINDS.map((k) => `<option value="${k}">${esc(CASE_LABEL[k])}</option>`).join("")}</select></label>
      <label>What happened <textarea name="summary" rows="3" maxlength="4000" required></textarea></label><button class="btn small">Open</button></form></section>`;
}

function hiring(v: TeamView): string {
  const list = v.candidates ?? [];
  return `<section class="panel">${list.length ? `<div class="tablewrap"><table class="tbl"><thead><tr><th>Candidate</th><th>Role</th><th>Stage</th><th>Move</th></tr></thead><tbody>${list.map((c) => `<tr><td>${esc(c.name)}${safeUrl(c.portfolio) ? ` <a href="${esc(safeUrl(c.portfolio))}" rel="noopener noreferrer" target="_blank">portfolio ↗</a>` : ""}${c.note ? `<div class="sub">${esc(c.note)}</div>` : ""}</td><td>${esc(c.role)}</td><td>${esc(HIRING_LABEL[c.stage as HiringStage] ?? c.stage)}</td>
      <td>${hiringMoves(c.stage as HiringStage).map((s) => `<form method="post" action="/team/hiring/${c.id}" class="inline"><input type="hidden" name="stage" value="${s}"><button class="linkbtn">${esc(HIRING_LABEL[s])}</button></form>`).join(" ")}</td></tr>`).join("")}</tbody></table></div>` : `<div class="empty">No candidates.</div>`}
    <p class="hint">Stages are notes for you: moving to Offer or Hired sends nothing. Invite a new hire yourself from Settings → Security when you're ready, and add them to the team for onboarding.</p></section>
    <section class="panel"><h2>Add a candidate</h2><form method="post" action="/team/hiring" class="acctform">
      <label>Name <input name="name" maxlength="120" required></label><label>Role <input name="role" maxlength="80" placeholder="Editor, narrator, artist…"></label>
      <label>Portfolio link <input name="portfolio" type="url" maxlength="500" placeholder="https://…"></label><label>Note <input name="note" maxlength="500"></label>
      <button class="btn small">Add</button></form></section>`;
}

export function renderTeam(shell: Shell, v: TeamView): string {
  const body = v.tab === "knowledge" ? knowledge(v) : v.tab === "goals" ? goals(v) : v.tab === "metrics" ? metrics(v) : v.tab === "cases" ? cases(v) : hiring(v);
  return layout(TAB_LABEL[v.tab], shell, `${pageHeader("Team")}
    <nav class="viewtabs" aria-label="Team">${v.tabs.map((t) => `<a href="/team?tab=${t}"${t === v.tab ? ' aria-current="page"' : ""}>${esc(TAB_LABEL[t])}</a>`).join("")}</nav>
    ${v.msg ? `<p class="flash" role="status">${esc(v.msg)}</p>` : ""}${body}`);
}

export const ALL_TABS: TeamTab[] = ["knowledge", "goals", "metrics", "cases", "hiring"];
export { HIRING_STAGES };
