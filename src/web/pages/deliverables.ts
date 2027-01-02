/**
 * Deliverables (Sprint 02 §11, §14): the board (kanban by state, drag and
 * drop with a Move menu for keyboards and phones), a timeline by due date,
 * and each deliverable with its versions, review checklist and extension
 * requests. The contractor's own view is in pages/portal.ts.
 */
import { CHANNELS } from "../../catalog.js";
import type { Deliverable, Extension, ReviewTemplate, Version } from "../../db/deliverables.js";
import { ORG_TZ, TEAM_TZ, dateIn, renderIn, shiftDate, usDate } from "../../parse/derive.js";
import { DELIVERABLE_KINDS, DELIVERABLE_STATES, KIND_LABEL, STATE_LABEL, dueState, timelineBars, type DeliverableState } from "../../production/deliverables.js";
import { SCRIPT_OPEN } from "../csp.js";
import { esc, safeUrl } from "../html.js";
import { channelColour, layout, pageHeader, type Shell } from "../page.js";

export interface BoardFilters { view: "board" | "timeline"; channel: string; kind: string; person: string; only: string[] | null }

const DUE_LABEL = { none: "", done: "", late: "Late", today: "Due today", soon: "Due soon", later: "" } as const;
const when = (d: Date | null) => (d ? renderIn(d, ORG_TZ, "ET") : "—");

function filters(f: BoardFilters, people: Array<{ id: number; label: string }>): string {
  const q = (view: string) => `/production/deliverables?${new URLSearchParams({ view, channel: f.channel, kind: f.kind, person: f.person }).toString()}`;
  return `<nav class="viewtabs" aria-label="Views"><a href="${esc(q("board"))}"${f.view === "board" ? ' aria-current="page"' : ""}>Board</a><a href="${esc(q("timeline"))}"${f.view === "timeline" ? ' aria-current="page"' : ""}>Timeline</a></nav>
  <form class="filters" method="get" action="/production/deliverables">
    <input type="hidden" name="view" value="${esc(f.view)}">
    <select name="channel" aria-label="Channel" data-autosubmit><option value="">All channels</option>${CHANNELS.filter((c) => !f.only || f.only.includes(c.name)).map((c) => `<option${c.name === f.channel ? " selected" : ""}>${esc(c.name)}</option>`).join("")}</select>
    <select name="kind" aria-label="Kind" data-autosubmit><option value="">Every kind</option>${DELIVERABLE_KINDS.map((k) => `<option value="${k}"${k === f.kind ? " selected" : ""}>${esc(KIND_LABEL[k])}</option>`).join("")}</select>
    <select name="person" aria-label="Person" data-autosubmit><option value="">Everyone</option>${people.map((p) => `<option value="${p.id}"${String(p.id) === f.person ? " selected" : ""}>${esc(p.label)}</option>`).join("")}</select>
    <noscript><button class="clear secondary">Show</button></noscript>
  </form>`;
}

function card(d: Deliverable, now: Date): string {
  const due = dueState(d.dueAt, d.state, now);
  const title = d.title || d.recordTitle || KIND_LABEL[d.kind];
  return `<article class="kcard dcard" draggable="true" data-id="${d.id}" style="--ch:${esc(channelColour(d.channel))}">
    <a class="t" href="/production/deliverables/${d.id}">${esc(title)}</a>
    <div class="sub">${esc(KIND_LABEL[d.kind])} · ${esc(d.channel)}${d.personName ? ` · ${esc(d.personName)}` : " · <em>no one yet</em>"}</div>
    <div class="sub">${d.dueAt ? esc(when(d.dueAt)) : "No deadline"}${DUE_LABEL[due] ? ` <span class="pill ${due === "late" ? "bad" : "warn"}">${DUE_LABEL[due]}</span>` : ""}${d.versions ? ` · v${d.versions}` : ""}${d.pendingExtension ? ` <span class="pill warn">Extension asked</span>` : ""}</div>
    <form method="post" action="/production/deliverables/${d.id}/move" class="dmove"><input type="hidden" name="v" value="${d.rowVersion}"><label class="sr">Move to</label>
      <select name="to" aria-label="Move ${esc(title)} to">${DELIVERABLE_STATES.map((s) => `<option value="${s}"${s === d.state ? " selected" : ""}>${esc(STATE_LABEL[s])}</option>`).join("")}</select><button class="linkbtn">Move</button></form>
  </article>`;
}

/** Drag a card onto a column: posts the same Move form (so the server checks it the same way). */
const DRAG_SCRIPT = `${SCRIPT_OPEN}
(function () {
  var dragged = null;
  document.addEventListener("dragstart", function (e) { var c = e.target.closest && e.target.closest(".dcard"); if (!c) return; dragged = c; c.classList.add("dragging"); e.dataTransfer.effectAllowed = "move"; e.dataTransfer.setData("text/plain", c.getAttribute("data-id")); });
  document.addEventListener("dragend", function () { if (dragged) dragged.classList.remove("dragging"); dragged = null; document.querySelectorAll(".kcol.over").forEach(function (k) { k.classList.remove("over"); }); });
  document.querySelectorAll(".kcol[data-state]").forEach(function (col) {
    col.addEventListener("dragover", function (e) { if (!dragged) return; e.preventDefault(); col.classList.add("over"); });
    col.addEventListener("dragleave", function () { col.classList.remove("over"); });
    col.addEventListener("drop", function (e) {
      e.preventDefault(); col.classList.remove("over");
      if (!dragged) return;
      var form = dragged.querySelector("form.dmove"); if (!form) return;
      var sel = form.querySelector("select[name=to]"); var to = col.getAttribute("data-state");
      if (sel.value === to) return;
      sel.value = to; form.submit();
    });
  });
})();
</script>`;

export function renderDeliverables(shell: Shell, list: Deliverable[], f: BoardFilters, people: Array<{ id: number; label: string }>, extensions: number, canCreate: boolean, flash = ""): string {
  const now = new Date();
  const today = dateIn(ORG_TZ, now);
  let body: string;
  if (f.view === "timeline") {
    const from = shiftDate(today, -3);
    const to = shiftDate(today, 27);
    const days = Array.from({ length: 31 }, (_, i) => shiftDate(from, i));
    const dated = list.filter((d) => d.dueAt && d.state !== "cancelled");
    const bars = new Map(timelineBars(dated.map((d) => ({ id: d.id, start: dateIn(ORG_TZ, d.createdAt), end: dateIn(ORG_TZ, d.dueAt!) })), from, to).map((b) => [b.id, b]));
    const shown = dated.filter((d) => bars.has(d.id));
    body = shown.length
      ? `<div class="tablewrap gantt" role="table" aria-label="Deliverables by due date">
        <div class="grow ghead" role="row"><div class="glabel" role="columnheader">Deliverable</div><div class="gdays" role="columnheader" style="--n:${days.length}">${days.map((d) => `<span class="${d === today ? "today" : ""}">${esc(usDate(d).replace(/\/\d{4}$/, ""))}</span>`).join("")}</div></div>
        ${shown.map((d) => { const b = bars.get(d.id)!; return `<div class="grow" role="row"><div class="glabel" role="cell"><a href="/production/deliverables/${d.id}">${esc(d.title || d.recordTitle || KIND_LABEL[d.kind])}</a><span class="sub">${esc(KIND_LABEL[d.kind])} · ${esc(d.personName ?? "no one yet")}</span></div>
          <div class="gdays" role="cell" style="--n:${days.length}"><span class="gbar s-${d.state}${dueState(d.dueAt, d.state, now) === "late" ? " late" : ""}" style="grid-column:${b.col} / span ${b.span};--ch:${esc(channelColour(d.channel))}" title="${esc(`${STATE_LABEL[d.state]} · due ${when(d.dueAt)}`)}">${esc(STATE_LABEL[d.state])}</span></div></div>`; }).join("")}
      </div><p class="hint">Each bar runs from when the deliverable was set to its deadline. Undated deliverables are on the Board.</p>`
      : `<div class="empty">Nothing with a deadline in the next four weeks.</div>`;
  } else {
    const cols = DELIVERABLE_STATES.filter((s) => s !== "cancelled" || list.some((d) => d.state === "cancelled"));
    body = list.length
      ? `<div class="kanban" role="list">${cols.map((s: DeliverableState) => { const inCol = list.filter((d) => d.state === s); return `<section class="kcol" data-state="${s}" role="listitem" aria-label="${esc(STATE_LABEL[s])}"><h3>${esc(STATE_LABEL[s])} <span>${inCol.length}</span></h3>${inCol.map((d) => card(d, now)).join("") || `<p class="sub kempty">Nothing here.</p>`}</section>`; }).join("")}</div>
        <p class="hint">Drag a card to another column, or use its Move menu. Approving from here needs a handed-in version; to give feedback, open the card.</p>${DRAG_SCRIPT}`
      : `<div class="empty">No deliverables yet. Add one from a video's page (Production Control → a video → Deliverables).</div>`;
  }
  return layout("Deliverables", shell, `${pageHeader("Deliverables", canCreate ? `<a class="clear secondary" href="/production/control">Production Control</a>` : "")}
    ${flash ? `<p class="flash" role="status">${esc(flash)}</p>` : ""}
    ${extensions ? `<p class="flash warnflash"><a href="/production/deliverables?view=board#ext">${extensions} extension request${extensions === 1 ? "" : "s"} waiting for you</a> — answer them on each deliverable.</p>` : ""}
    ${filters(f, people)}
    <section class="panel dboard">${body}</section>`);
}

/** The Bits format check recorded with a version, for the reviewer. */
function bitsSummary(checks: unknown): string {
  const b = (checks as { bits?: { words: number | null; panels: number | null; problems: string[] } } | null)?.bits;
  if (!b) return "";
  return `<div class="bitscheck ${b.problems.length ? "bc-warn" : "bc-ok"}"><strong>Bits format:</strong> ${b.words ?? "?"} spoken words · ${b.panels ?? "?"} panels${b.problems.length ? `<ul>${b.problems.map((p) => `<li>${esc(p)}</li>`).join("")}</ul>` : " — matches the format."}</div>`;
}

const ACTION_LABEL: Record<string, string> = { submit: "handed in", review: "reviewed", cancel: "cancelled", reopen: "reopened" };

export function renderDeliverable(shell: Shell, d: Deliverable, detail: { versions: Version[]; extensions: Extension[]; transitions?: Array<{ from: string; to: string; action: string; reason: string; by: string; at: Date }> }, templates: ReviewTemplate[], flash = ""): string {
  const latest = detail.versions[0];
  const tmpl = templates.filter((t) => t.appliesTo === d.kind || (d.kind === "final" && t.appliesTo === "final") || (d.kind === "short" && t.appliesTo === "short") || (d.kind === "script" && t.appliesTo === "script"));
  const pending = detail.extensions.find((x) => x.state === "pending");
  return layout(d.title || KIND_LABEL[d.kind], shell, `${pageHeader(esc(d.title || d.recordTitle || KIND_LABEL[d.kind]), `<a class="clear secondary" href="/production/deliverables">← Deliverables</a>`)}
    ${flash ? `<p class="flash" role="status">${esc(flash)}</p>` : ""}
    <section class="panel"><dl class="facts">
      <div><dt>Kind</dt><dd>${esc(KIND_LABEL[d.kind])}</dd></div><div><dt>Channel</dt><dd>${esc(d.channel)}</dd></div>
      <div><dt>Who</dt><dd>${esc(d.personName ?? "No one yet")}</dd></div>
      <div><dt>Due</dt><dd>${d.dueAt ? `${esc(when(d.dueAt))} <span class="sub">${esc(renderIn(d.dueAt, TEAM_TZ, "IST"))}</span>` : "No deadline"}</dd></div>
      <div><dt>State</dt><dd>${esc(STATE_LABEL[d.state])}</dd></div>
      ${d.recordId ? `<div><dt>Video</dt><dd><a href="/r/${d.recordId}">${esc(d.recordTitle ?? "Open the video")}</a> · <a class="sub" href="/production/video/${d.recordId}#deliverables">stages</a>${d.airDate ? ` · airs ${esc(usDate(d.airDate))}` : ""}</dd></div>` : ""}
    </dl></section>
    ${pending ? `<section class="panel" id="ext"><h2>Extension asked</h2><p>${esc(pending.requestedBy)} asks to move the deadline to <strong>${esc(when(pending.requestedDue))}</strong>${pending.previousDue ? ` (from ${esc(when(pending.previousDue))})` : ""}.</p>${pending.reason ? `<blockquote>${esc(pending.reason)}</blockquote>` : ""}
      <div class="signacts"><form method="post" action="/production/deliverables/extensions/${pending.id}/decide"><input type="hidden" name="approve" value="1"><button class="btn small">Move the deadline</button></form>
      <form method="post" action="/production/deliverables/extensions/${pending.id}/decide"><input type="hidden" name="approve" value="0"><button class="clear secondary">Keep the deadline</button></form></div></section>` : ""}
    ${d.state === "submitted" && latest ? `<section class="panel" id="review"><h2>Review version ${latest.version}</h2>
      ${safeUrl(latest.link) ? `<p><a href="${esc(safeUrl(latest.link))}" rel="noopener noreferrer" target="_blank">Open what was handed in ↗</a></p>` : ""}${latest.note ? `<blockquote>${esc(latest.note)}</blockquote>` : ""}
      ${bitsSummary(latest.checks)}
      <form method="post" action="/production/deliverables/${d.id}/review" class="acctform"><input type="hidden" name="v" value="${d.rowVersion}">
        ${tmpl.map((t) => `<fieldset><legend>${esc(t.name)}</legend><input type="hidden" name="template" value="${esc(t.slug)}">${t.items.map((it, i) => `<label class="check"><input type="checkbox" name="tick" value="${esc(t.slug)}:${i}"> ${esc(it)}</label>`).join("")}</fieldset>`).join("")}
        <label>Feedback for ${esc(d.personName ?? "the person")} <textarea name="feedback" rows="4" maxlength="4000" placeholder="What's good, and what needs to change"></textarea></label>
        <div class="signacts"><button class="btn small" name="decision" value="approved">Approve</button><button class="clear secondary" name="decision" value="changes">Ask for changes</button></div>
        <p class="hint">Unticked checklist items are added to the feedback when you ask for changes. Nothing here affects anyone's pay or standing.</p>
      </form></section>` : ""}
    <section class="panel"><h2>Versions <span class="n">${detail.versions.length}</span></h2>
      ${detail.versions.length ? `<ol class="plain versions">${detail.versions.map((v) => `<li><strong>v${v.version}</strong> · ${esc(v.submittedBy)} · ${esc(when(v.submittedAt))} · ${v.review === "approved" ? `<span class="pill ok">Approved</span>` : v.review === "changes" ? `<span class="pill warn">Changes asked</span>` : `<span class="pill">Waiting</span>`}
        ${safeUrl(v.link) ? ` · <a href="${esc(safeUrl(v.link))}" rel="noopener noreferrer" target="_blank">Link ↗</a>` : ""}${v.note ? `<div class="sub">${esc(v.note)}</div>` : ""}${v.feedback ? `<blockquote>${esc(v.feedback)}</blockquote>` : ""}</li>`).join("")}</ol>` : `<div class="empty">Nothing handed in yet.</div>`}
    </section>
    <section class="panel" id="state"><h2>Change its state</h2>
      <form method="post" action="/production/deliverables/${d.id}/move" class="acctform"><input type="hidden" name="v" value="${d.rowVersion}">
        <label>Move to <select name="to">${d.state === "cancelled" ? `<option value="open">To do (reopen)</option>` : `${d.state === "open" ? "" : `<option value="open">To do (reopen)</option>`}<option value="cancelled">Cancelled</option>`}</select></label>
        <label>Why <input name="reason" maxlength="500" placeholder="${d.state === "approved" ? "Needed to reopen approved work" : "Optional"}"${d.state === "approved" ? " required" : ""}></label>
        <button class="clear secondary">Move</button></form>
      <p class="hint">Handing in and reviewing have their own buttons. Every change is kept below.</p>
      ${detail.transitions?.length ? `<ol class="plain transitions">${detail.transitions.map((x) => `<li>${esc(when(x.at))}: ${esc(STATE_LABEL[x.from as DeliverableState] ?? x.from)} → <strong>${esc(STATE_LABEL[x.to as DeliverableState] ?? x.to)}</strong> <span class="sub">${esc(ACTION_LABEL[x.action] ?? x.action)}${x.by ? ` by ${esc(x.by)}` : ""}</span>${x.reason ? `<div class="sub">${esc(x.reason)}</div>` : ""}</li>`).join("")}</ol>` : ""}
    </section>
    ${detail.extensions.filter((x) => x.state !== "pending").length ? `<section class="panel"><h2>Past extension requests</h2><ul class="plain">${detail.extensions.filter((x) => x.state !== "pending").map((x) => `<li>${esc(when(x.createdAt))}: to ${esc(when(x.requestedDue))} — ${x.state === "approved" ? "moved" : "kept"}${x.decidedBy ? ` by ${esc(x.decidedBy)}` : ""}</li>`).join("")}</ul></section>` : ""}`);
}

/** The Deliverables panel on a video's page: what's owed for it, and a form to add one. */
export function videoDeliverables(recordId: number, list: Deliverable[], people: Array<{ id: number; label: string }>): string {
  return `<section class="panel" id="deliverables"><h2>Deliverables <span class="n">${list.length}</span></h2>
    ${list.length ? `<ul class="plain">${list.map((d) => `<li><a href="/production/deliverables/${d.id}">${esc(KIND_LABEL[d.kind])}${d.title ? `: ${esc(d.title)}` : ""}</a> · ${esc(d.personName ?? "no one yet")} · ${esc(STATE_LABEL[d.state])}${d.dueAt ? ` · due ${esc(when(d.dueAt))}` : ""}</li>`).join("")}</ul>` : `<p class="sub">Nothing tracked as a deliverable for this video yet.</p>`}
    <details><summary class="linkbtn">Add a deliverable</summary>
    <form method="post" action="/production/video/${recordId}/deliverable" class="acctform">
      <label>Kind <select name="kind">${DELIVERABLE_KINDS.map((k) => `<option value="${k}">${esc(KIND_LABEL[k])}</option>`).join("")}</select></label>
      <label>Who <select name="person"><option value="">No one yet</option>${people.map((p) => `<option value="${p.id}">${esc(p.label)}</option>`).join("")}</select></label>
      <label>Due (New York) <input type="date" name="due"> <input type="time" name="time" value="18:00"></label>
      <label>Title (optional) <input name="title" maxlength="160"></label>
      <button class="btn small">Add</button></form></details>
  </section>`;
}
