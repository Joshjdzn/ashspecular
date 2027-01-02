/**
 * Scheduling (Sprint 02 §12): capacity per person per day, what needs a
 * decision, who could take each unassigned deliverable and why, and a
 * what-if for time away. Recommendations only: assigning is one click, and
 * it's audited like any other change.
 */
import type { Candidate, DayLoad, ScheduleConflict, SPerson } from "../../production/schedule.js";
import { CAPACITY_BOUNDS, itemHref } from "../../production/schedule.js";
import { KIND_LABEL, type DeliverableKind } from "../../production/deliverables.js";
import { usDate } from "../../parse/derive.js";
import { esc } from "../html.js";
import { layout, pageHeader, type Shell } from "../page.js";

export interface ScheduleView {
  today: string;
  capacity: number;
  grid: Array<{ person: SPerson; days: DayLoad[]; total: number }>;
  conflicts: ScheduleConflict[];
  suggestions: Array<{ id: number; title: string; kind: string; channel: string; due: string | null; candidates: Candidate[] }>;
  people: SPerson[];
  scenario: { personId: number; from: string; to: string; label: string; created: ScheduleConflict[] } | null;
  canEdit: boolean;
  msg: string;
}

const md = (d: string) => usDate(d).replace(/\/\d{4}$/, "");
const kind = (k: string) => KIND_LABEL[k as DeliverableKind] ?? k;
const WHY = { away: "Away that day", over_capacity: "Over capacity", unassigned_soon: "Nobody assigned", unmatched: "Name not matched", overdue: "Overdue" } as const;
const STATUS: Record<string, string> = { recommended: "Recommended", eligible: "Eligible", at_capacity: "At capacity", unavailable: "Unavailable", not_eligible: "Not their kind of work", unknown: "Roles unknown" };
const SOURCE: Record<string, string> = { vo: "VO assignment", edit: "Editing assignment", owner: "Your VO", elsewhere: "" };

function conflictList(list: ScheduleConflict[], empty: string): string {
  return list.length
    ? `<ul class="plain dlist">${list.map((c) => `<li><a href="${esc(itemHref(c.item))}"><strong>${esc(c.item.title)}</strong></a>${c.item.source && SOURCE[c.item.source] ? ` <span class="sub">${esc(SOURCE[c.item.source]!)}</span>` : ""}${c.why === "unmatched" ? ` <a class="sub" href="/people/reconcile">match it</a>` : ""} <span class="pill ${c.why === "away" ? "bad" : "warn"}">${WHY[c.why]}</span>
        <div class="sub">${esc(kind(c.item.kind))} · ${esc(c.item.channel)}${c.item.due ? ` · due ${esc(usDate(c.item.due))}` : ""}${c.person ? ` · ${esc(c.person.label)}` : ""} — ${esc(c.detail)}</div></li>`).join("")}</ul>`
    : `<div class="empty">${esc(empty)}</div>`;
}

export function renderSchedule(shell: Shell, v: ScheduleView): string {
  const days = v.grid[0]?.days.map((d) => d.day) ?? [];
  const busy = v.grid.filter((g) => g.total > 0 || g.days.some((d) => d.away));
  return layout("Scheduling", shell, `${pageHeader("Scheduling", `<a class="clear secondary" href="/production/deliverables">Deliverables</a>`)}
    ${v.msg ? `<p class="flash" role="status">${esc(v.msg)}</p>` : ""}
    <p class="hint">One view of who has what, built from deliverables, their deadlines (Settings → Production policies) and time away. It suggests; you decide.</p>
    <section class="panel" id="decide"><h2>Needs a decision <span class="n">${v.conflicts.length}</span></h2>${conflictList(v.conflicts, "Nothing clashes: no one has work due while away, over capacity, or unassigned in the next five days.")}</section>
    <section class="panel" id="suggest"><h2>Who could take it <span class="n">${v.suggestions.length}</span></h2>
      ${v.suggestions.length ? v.suggestions.map((s) => `<article class="suggest"><h3><a href="/production/deliverables/${s.id}">${esc(s.title)}</a> <span class="sub">${esc(kind(s.kind))} · ${esc(s.channel)}${s.due ? ` · due ${esc(usDate(s.due))}` : ""}</span></h3>
        <ol class="plain cands">${s.candidates.filter((c, i) => i < 3 || c.status === "recommended").slice(0, 4).map((c) => `<li class="${c.blocked ? "muted" : ""}"><strong>${esc(c.person.label)}</strong> <span class="pill ${c.status === "recommended" ? "ok" : c.blocked ? "soft" : ""}">${esc(STATUS[c.status] ?? c.status)}</span> <span class="sub">${esc(c.blocked ? `${c.blocked}${c.reasons.length ? ` · ${c.reasons.join(" · ")}` : ""}` : c.reasons.join(" · "))}</span>
          ${!v.canEdit ? "" : c.blocked ? `<details class="exception"><summary>Give anyway</summary><form method="post" action="/production/deliverables/${s.id}/assign" class="acctform"><input type="hidden" name="person" value="${c.person.id}"><input type="hidden" name="exception" value="1"><label>Why make an exception <input name="reason" required maxlength="300" placeholder="e.g. cross-training"></label><button class="linkbtn">Give to ${esc(c.person.label)}</button></form></details>` : `<form method="post" action="/production/deliverables/${s.id}/assign" class="inline"><input type="hidden" name="person" value="${c.person.id}"><button class="linkbtn">Give to ${esc(c.person.label)}</button></form>`}</li>`).join("") || `<li class="sub">No one on the team yet.</li>`}</ol></article>`).join("") : `<div class="empty">Every open deliverable has someone.</div>`}
    </section>
    <section class="panel" id="capacity"><h2>Next two weeks</h2>
      ${busy.length ? `<div class="tablewrap"><table class="tbl capgrid"><thead><tr><th>Person</th>${days.map((d) => `<th class="${d === v.today ? "today" : ""}">${esc(md(d))}</th>`).join("")}</tr></thead>
        <tbody>${busy.map((g) => `<tr><th scope="row">${esc(g.person.label)}</th>${g.days.map((d) => `<td class="${d.away ? "away" : ""}${d.over ? " over" : ""}" title="${esc(`${d.due} due (${d.load} unit${d.load === 1 ? "" : "s"})${d.away ? ", away" : ""}${d.over ? ", over capacity" : ""}`)}">${d.away ? "off" : d.load || ""}</td>`).join("")}</tr>`).join("")}</tbody></table></div>
        <p class="hint">Numbers are units of work due that day (a first cut is 2; revisions, thumbnails and finals ½; the rest 1). "off" is time away; red is over that person's capacity (${v.capacity} unless set for them on Team &amp; workload).</p>` : `<div class="empty">Nobody has deliverables due or time away in the next two weeks.</div>`}
      ${v.canEdit ? `<form method="post" action="/production/schedule/capacity" class="inline acctform"><label>Studio capacity per person per day (units) <input type="number" name="capacity" min="${CAPACITY_BOUNDS.min}" max="${CAPACITY_BOUNDS.max}" value="${v.capacity}"></label><button class="clear secondary">Save</button></form>` : ""}
    </section>
    <section class="panel" id="whatif"><h2>What if someone's away?</h2>
      <form method="get" action="/production/schedule#whatif" class="acctform">
        <label>Who <select name="who">${v.people.map((p) => `<option value="${p.id}"${v.scenario?.personId === p.id ? " selected" : ""}>${esc(p.label)}</option>`).join("")}</select></label>
        <label>From <input type="date" name="from" value="${esc(v.scenario?.from ?? "")}" required></label><label>To <input type="date" name="to" value="${esc(v.scenario?.to ?? "")}" required></label>
        <button class="clear secondary">Show what would clash</button></form>
      ${v.scenario ? `<h3>If ${esc(v.scenario.label)} is away ${esc(usDate(v.scenario.from))}–${esc(usDate(v.scenario.to))}</h3>${conflictList(v.scenario.created, "Nothing new would clash.")}<p class="hint">Nothing is saved. To record real time away, use Team & workload.</p>` : ""}
    </section>`);
}
