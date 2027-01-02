/**
 * Automation rules (Sprint 02 §29): the list, a form to add one, and what
 * fired recently. Rules start off and in dry run; the only thing one can do
 * is put a notice in people's Inbox.
 */
import { NOTIFY, TRIGGERS, type Trigger } from "../../automation/rules.js";
import type { Rule } from "../../db/rules.js";
import { ORG_TZ, renderIn } from "../../parse/derive.js";
import { esc, safeHref } from "../html.js";
import { layout, pageHeader, type Shell } from "../page.js";

const PERM_LABEL: Record<string, string> = {
  "production.edit": "people who manage production", "production.view": "everyone who sees production", "people.manage": "people who manage the team",
  "finance.edit": "people who manage finance", "finance.view": "everyone who sees finance",
};

export function renderRules(shell: Shell, rules: Rule[], runs: Array<{ rule: string; outcome: string; title: string; href: string; firedAt: Date }>, msg: string): string {
  const triggers = Object.entries(TRIGGERS) as Array<[Trigger, (typeof TRIGGERS)[Trigger]]>;
  return layout("Automation rules", shell, `${pageHeader("Automation rules", `<a class="clear secondary" href="/automation">Automation Centre</a>`)}
    ${msg ? `<p class="flash" role="status">${esc(msg)}</p>` : ""}
    <p class="hint">A rule puts a notice in people's Inbox when something has been true for long enough. That's all a rule can do: it never messages anyone outside the board, moves money, or changes anyone's work, pay or standing. New rules start <strong>off</strong> and in <strong>dry run</strong> (they record what they would have done); checked every hour.</p>
    <section class="panel"><h2>Rules <span class="n">${rules.length}</span></h2>
      ${rules.length ? `<ul class="plain dlist">${rules.map((r) => `<li><strong>${esc(r.name)}</strong> ${r.enabled ? (r.dryRun ? `<span class="pill warn">Dry run</span>` : `<span class="pill ok">On</span>`) : `<span class="pill">Off</span>`}
        <div class="sub">${esc(TRIGGERS[r.trigger].label)} · ${r.threshold} ${esc(TRIGGERS[r.trigger].unit)} → tell ${esc(PERM_LABEL[r.notify] ?? r.notify)} · fired ${r.fired} time${r.fired === 1 ? "" : "s"}</div>
        <div class="ib-acts"><form method="post" action="/automation/rules/${r.id}" class="inline"><input type="hidden" name="enabled" value="${r.enabled ? "0" : "1"}"><button class="linkbtn">${r.enabled ? "Turn off" : "Turn on"}</button></form>
        <form method="post" action="/automation/rules/${r.id}" class="inline"${r.dryRun ? ` data-confirm="Let this rule notify people for real?"` : ""}><input type="hidden" name="dryRun" value="${r.dryRun ? "0" : "1"}"><button class="linkbtn">${r.dryRun ? "Notify for real" : "Back to dry run"}</button></form></div></li>`).join("")}</ul>` : `<div class="empty">No rules yet.</div>`}
    </section>
    <section class="panel"><h2>Add a rule</h2>
      <form method="post" action="/automation/rules" class="acctform">
        <label>When <select name="trigger">${triggers.map(([k, d]) => `<option value="${k}">${esc(d.label)}</option>`).join("")}</select></label>
        <label>For at least (hours, days, or the reserve size, as the trigger says) <input type="number" name="threshold" min="0" max="720" value="24"></label>
        <label>Tell <select name="notify">${[...new Set(Object.values(NOTIFY).flat())].map((p) => `<option value="${p}">${esc(PERM_LABEL[p] ?? p)}</option>`).join("")}</select></label>
        <label>Name (optional) <input name="name" maxlength="80"></label>
        <button class="btn small">Add (off, dry run)</button></form>
      <p class="hint">Finance triggers can only tell Finance. A rule fires once per thing it spots (once a day for a low reserve).</p></section>
    <section class="panel"><h2>Recently</h2>
      ${runs.length ? `<ul class="plain dlist">${runs.map((x) => `<li>${x.outcome === "dry_run" ? `<span class="pill warn">Would have</span>` : `<span class="pill ok">Notified</span>`} <a href="${esc(safeHref(x.href))}">${esc(x.title)}</a><div class="sub">${esc(x.rule)} · ${esc(renderIn(x.firedAt, ORG_TZ, "ET"))}</div></li>`).join("")}</ul>` : `<div class="empty">Nothing has fired yet.</div>`}
    </section>`);
}
