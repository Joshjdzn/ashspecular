/**
 * The contractor's workspace (Sprint 02 §16): their own deliverables, one at
 * a time with its versions and feedback, handing in a new version, asking for
 * more time, and their availability. Only ever their own data.
 */
import type { Deliverable, Extension, Version } from "../../db/deliverables.js";
import type { FindingRow, PassRow } from "../../db/scriptreview.js";
import { passWaitingOn } from "../../production/scriptreview.js";
import { ORG_TZ, TEAM_TZ, renderIn, usDate } from "../../parse/derive.js";
import { BITS_RULES, KIND_LABEL, STATE_LABEL, dueState, isBitsChannel, wordCount } from "../../production/deliverables.js";
import { esc, safeUrl } from "../html.js";
import { layout, pageHeader } from "../page.js";

const both = (d: Date) => `${renderIn(d, ORG_TZ, "ET")} · ${renderIn(d, TEAM_TZ, "IST")}`;

export function portalDeliverables(list: Deliverable[]): string {
  const now = new Date();
  const open = list.filter((d) => d.state !== "approved" && d.state !== "cancelled");
  return `<section class="panel" id="deliverables"><h2>To hand in <span class="n">${open.length}</span></h2>
    ${open.length ? `<ul class="plain dlist">${open.map((d) => { const due = dueState(d.dueAt, d.state, now); return `<li><a href="/me/deliverables/${d.id}"><strong>${esc(d.title || d.recordTitle || KIND_LABEL[d.kind])}</strong></a>
      <div class="sub">${esc(KIND_LABEL[d.kind])} · ${esc(d.channel)} · ${esc(STATE_LABEL[d.state])}${d.dueAt ? ` · due ${esc(both(d.dueAt))}` : ""}${due === "late" ? ` <span class="pill bad">Late</span>` : due === "today" ? ` <span class="pill warn">Today</span>` : ""}${d.state === "changes" ? ` <span class="pill warn">Feedback for you</span>` : ""}</div></li>`; }).join("")}</ul>` : `<div class="empty">Nothing to hand in right now.</div>`}
  </section>`;
}

export function portalAvailability(windows: Array<{ id: number; kind: string; startsOn: string; endsOn: string; confidence: string }>): string {
  return `<section class="panel" id="availability"><h2>When you're away</h2>
    ${windows.length ? `<ul class="plain">${windows.map((w) => `<li>${esc(usDate(w.startsOn))}${w.endsOn !== w.startsOn ? `–${esc(usDate(w.endsOn))}` : ""} · ${w.kind === "time_off" ? "Time off" : "Unavailable"}${w.confidence === "tentative" ? " (maybe)" : ""}
      <form method="post" action="/me/availability/${w.id}/remove" class="inline"><button class="linkbtn">Remove</button></form></li>`).join("")}</ul>` : `<p class="sub">No time away planned.</p>`}
    <form method="post" action="/me/availability" class="acctform">
      <label>From <input type="date" name="from" required></label><label>To <input type="date" name="to" required></label>
      <label><input type="checkbox" name="tentative" value="1"> Not sure yet</label>
      <button class="btn small">Add time away</button></form>
    <p class="hint">Managers see the dates only, so work can be planned around them. You don't need to give a reason.</p>
  </section>`;
}

export function renderPortalDeliverable(d: Deliverable, detail: { versions: Version[]; extensions: Extension[] }, flash = ""): string {
  const canSubmit = d.state === "open" || d.state === "changes";
  const pending = detail.extensions.find((x) => x.state === "pending");
  const lastFeedback = detail.versions.find((v) => v.review === "changes");
  return layout(d.title || KIND_LABEL[d.kind], null, `${pageHeader(esc(d.title || d.recordTitle || KIND_LABEL[d.kind]), `<a class="clear secondary" href="/me">← My assignments</a>`)}
    ${flash ? `<p class="flash" role="status">${esc(flash)}</p>` : ""}
    <section class="panel"><dl class="facts">
      <div><dt>Work</dt><dd>${esc(KIND_LABEL[d.kind])} · ${esc(d.channel)}</dd></div>
      <div><dt>Due</dt><dd>${d.dueAt ? esc(both(d.dueAt)) : "No deadline"}</dd></div>
      <div><dt>Where it stands</dt><dd>${esc(STATE_LABEL[d.state])}</dd></div>
    </dl></section>
    ${d.state === "changes" && lastFeedback ? `<section class="panel"><h2>Feedback on version ${lastFeedback.version}</h2><blockquote>${esc(lastFeedback.feedback)}</blockquote></section>` : ""}
    ${canSubmit ? `<section class="panel"><h2>Hand in ${detail.versions.length ? "a new version" : "your work"}</h2>
      <form method="post" action="/me/deliverables/${d.id}/submit" class="acctform">
        <label>Link to your work <input name="link" type="url" inputmode="url" placeholder="https://…" maxlength="1000"></label>
        <label>Note (optional) <textarea name="note" rows="3" maxlength="2000"></textarea></label>
        ${d.kind === "script" && !isBitsChannel(d.channel) ? `<label>Paste the script (optional) <textarea name="script" rows="5" maxlength="100000" placeholder="Kept with this version so words can be counted and versions compared. The document link stays the original."></textarea></label>` : ""}
        ${isBitsChannel(d.channel) ? `<fieldset class="bitsfmt"><legend>Bits format</legend>
          <label>The script <textarea name="script" rows="6" maxlength="20000" placeholder="Exactly ${BITS_RULES.words} spoken words. Directions in [brackets] aren't counted."></textarea></label>
          <label>Panels <input name="panels" type="number" inputmode="numeric" min="1" max="99" placeholder="${BITS_RULES.panelsMin}–${BITS_RULES.panelsMax}"></label>
          <label class="check"><input type="checkbox" name="ai" value="1"> Some artwork was made with AI</label>
          <p class="hint">AI imagery can't be used for Bits (company policy). Words and panels are checked for the reviewer.</p></fieldset>` : ""}
        <button class="btn small">Hand in</button></form></section>` : ""}
    ${d.state !== "approved" && d.state !== "cancelled" ? `<section class="panel"><h2>Need more time?</h2>
      ${pending ? `<p>You asked for ${esc(both(pending.requestedDue))}. The manager will answer here.</p>` : `<form method="post" action="/me/deliverables/${d.id}/extension" class="acctform">
        <label>New date (New York) <input type="date" name="date" required> <input type="time" name="time" value="18:00"></label>
        <label>Why (optional) <input name="reason" maxlength="1000"></label>
        <button class="clear secondary">Ask for more time</button></form><p class="hint">Asking early is always fine. The deadline only moves once it's agreed.</p>`}</section>` : ""}
    <section class="panel"><h2>Your versions</h2>
      ${detail.versions.length ? `<ol class="plain versions">${detail.versions.map((v) => `<li><strong>v${v.version}</strong> · ${esc(both(v.submittedAt))} · ${v.review === "approved" ? "Approved" : v.review === "changes" ? "Changes asked" : "Waiting for review"}${safeUrl(v.link) ? ` · <a href="${esc(safeUrl(v.link))}" rel="noopener noreferrer" target="_blank">Link ↗</a>` : ""}${v.feedback ? `<blockquote>${esc(v.feedback)}</blockquote>` : ""}</li>`).join("")}</ol>` : `<p class="sub">Nothing handed in yet.</p>`}
    </section>`);
}

/** Reviews assigned to the person (S03 §10), on My assignments. */
export function portalReviews(list: Array<{ deliverableId: number; code: string; label: string; title: string; channel: string; waiting: boolean }>): string {
  if (!list.length) return "";
  return `<section class="panel" id="reviews"><h2>Reviews for you <span class="n">${list.length}</span></h2>
    <ul class="plain dlist">${list.map((r) => `<li><a href="/me/reviews/${r.deliverableId}"><strong>${esc(r.title)}</strong></a><div class="sub">Pass ${esc(r.code)} · ${esc(r.label)} · ${esc(r.channel)}${r.waiting ? " · waiting for an earlier pass" : ""}</div></li>`).join("")}</ul></section>`;
}

/** A reviewer's page for one script: the latest version, their pass's instructions, finishing it, raising findings. */
export function renderReviewerPage(d: Deliverable, passes: PassRow[], findings: FindingRow[], versions: Version[], personId: number, flash = ""): string {
  const latest = versions[0];
  const mine = passes.filter((p) => p.reviewerPersonId === personId);
  return layout("Script review", null, `${pageHeader(esc(d.title || d.recordTitle || "Script review"), `<a class="clear secondary" href="/me#reviews">← My assignments</a>`)}
    ${flash ? `<p class="flash" role="status">${esc(flash)}</p>` : ""}
    <section class="panel"><h2>${latest ? `Version ${latest.version}` : "Nothing handed in yet"}</h2>
      ${latest && safeUrl(latest.link) ? `<p><a href="${esc(safeUrl(latest.link))}" rel="noopener noreferrer" target="_blank">Open the script ↗</a> <span class="sub">(highlight in the document as usual)</span></p>` : ""}
      ${latest?.body ? `<p class="sub">${wordCount(latest.body)} words</p><details><summary>Read it here</summary><div class="scripttext">${esc(latest.body)}</div></details>` : ""}
    </section>
    ${mine.map((p) => { const waiting = passWaitingOn(passes, p.code); return `<section class="panel"><h2>Pass ${esc(p.code)} · ${esc(p.label)} ${p.state === "done" ? `<span class="pill ok">done</span>` : waiting.length ? `<span class="pill soft">waits for ${esc(waiting.join(", "))}</span>` : ""}</h2>
      <p>${esc(p.instructions)}</p>
      ${p.state === "open" && !waiting.length && latest ? `<form method="post" action="/me/reviews/${d.id}/${esc(p.code)}/done" class="acctform"><label>Notes for the team <textarea name="notes" rows="3" maxlength="4000"></textarea></label><button class="btn small">Finish this pass</button></form>` : ""}
      <form method="post" action="/me/reviews/${d.id}/findings" class="acctform"><input type="hidden" name="pass" value="${esc(p.code)}"><label>Raise a finding <input name="body" required maxlength="4000" placeholder="What, and where in the script"></label><label class="check"><input type="checkbox" name="blocking" value="1"> Must be fixed before approval</label><button class="clear secondary">Add</button></form></section>`; }).join("")}
    ${findings.length ? `<section class="panel"><h2>Findings so far</h2><ul class="plain">${findings.map((f) => `<li class="${f.resolved ? "muted" : ""}"><strong>${esc(f.passCode)}</strong>${f.blocking ? ` <span class="pill ${f.resolved ? "soft" : "bad"}">blocking</span>` : ""} ${esc(f.body)}${f.resolved ? ` <span class="sub">resolved: ${esc(f.resolution)}</span>` : ""}</li>`).join("")}</ul></section>` : ""}`);
}
