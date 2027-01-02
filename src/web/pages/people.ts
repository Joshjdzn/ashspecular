/**
 * Team & workload (/people), the Shorts reserve (/production/shorts) and
 * production policies (/settings/policies). Server-rendered; every value
 * from outside goes through esc().
 */
import { POLICY_DEFS, type Deadline, type PolicyRow } from "../../production/policy.js";
import { PERSON_CAPACITY_BOUNDS } from "../../production/schedule.js";
import { usDate } from "../../parse/derive.js";
import { esc } from "../html.js";
import type { ShortBatch } from "../../db/deliverables.js";
import { batchProgress } from "../../production/deliverables.js";
import { layout, pageHeader, type Shell } from "../page.js";
import type { Conflict, Load, MatchSuggestion, Window } from "../people.js";
import type { AliasRow } from "../../db/identity.js";
import { SHORT_LABEL, SHORT_STATES, type ReserveRow } from "../shorts.js";

const KIND_LABEL: Record<Window["kind"], string> = { time_off: "Time off", unavailable: "Unavailable", working_hours: "Working hours" };
const WHY_LABEL: Record<Conflict["why"], string> = { time_off: "is on time off", unavailable: "is unavailable", owner_day_off: "is your day off" };
const span = (a: string, b: string) => (a === b ? usDate(a) : `${usDate(a)} – ${usDate(b)}`);
const flash = (msg?: string) => (msg ? `<p class="flash" role="status">${esc(msg.slice(0, 200))}</p>` : "");

export interface PeopleView {
  today: string;
  loads: Load[];
  conflicts: Conflict[];
  windows: Window[];
  directory: Array<{ id: number; label: string; keys: string[] }>;
  /** Each person's own capacity and whether they take new work (studio-wide managers only). */
  capacities?: Array<{ id: number; label: string; roles: string[]; capacity: number | null; accepting: boolean }>;
  studioCapacity?: number;
  canManage: boolean;
  msg?: string;
}

export function renderPeople(s: Shell, v: PeopleView): string {
  const loadRows = v.loads.map((l) => `<tr>
      <td><b>${esc(l.label)}</b>${l.role === "owner" ? "" : ` <span class="sub">${esc(l.role)}</span>`}</td>
      <td class="${l.overdue ? "late" : ""}">${l.overdue || "—"}</td><td>${l.next7 || "—"}</td><td>${l.next14 || "—"}</td><td>${l.offDays ? `${l.offDays} day${l.offDays === 1 ? "" : "s"}` : "—"}</td></tr>`).join("");
  const conflictList = v.conflicts.length
    ? `<ul class="inbox">${v.conflicts.map((c) => `<li class="${c.tentative ? "warn" : "late"}"><div>
        <div class="t"><a href="/production/video/${c.item.recordId}">${esc(c.item.title)}</a></div>
        <div class="why">${esc(c.item.what)} due ${esc(usDate(c.item.due))}, and ${esc(c.window?.label ?? "that day")} ${esc(WHY_LABEL[c.why])}${c.window ? ` (${esc(span(c.window.startsOn, c.window.endsOn))}${c.tentative ? ", tentative" : ""})` : ""}.</div>
        <div class="meta">${esc(c.item.channel ?? "")} · move the work, reassign it, or adjust the window.</div></div></li>`).join("")}</ul>`
    : `<div class="empty">No work lands on anyone's time off or your days off.</div>`;
  const options = [`<option value="">You</option>`, ...v.directory.map((d) => `<option value="${d.id}">${esc(d.label)}${d.keys.length ? "" : " (not linked to work yet)"}</option>`)].join("");
  const winRows = v.windows.filter((w, i, all) => all.findIndex((x) => x.id === w.id) === i).map((w) => `<tr>
      <td>${esc(w.label)}</td><td>${esc(KIND_LABEL[w.kind])}${w.confidence === "tentative" ? ` <span class="pill soft">tentative</span>` : ""}</td><td>${esc(span(w.startsOn, w.endsOn))}</td>
      <td class="hide-phone">${w.source === "ash-hq" ? `<span class="pill soft" title="From Ash HQ through the Ecosystem Bridge: dates only">Ash HQ</span>` : esc(w.source)}</td>
      <td>${v.canManage ? `<form method="post" action="/people/availability/${w.id}/remove" data-confirm="Remove this window?"><button class="linkbtn" aria-label="Remove ${esc(w.label)}'s ${esc(KIND_LABEL[w.kind].toLowerCase())}, ${esc(span(w.startsOn, w.endsOn))}">Remove</button></form>` : ""}</td></tr>`).join("");
  return layout("Team & workload", s, `${pageHeader("Team & workload", v.directory.length ? `<a class="clear secondary" href="/people/reconcile">Who's who</a>` : "")}
    ${flash(v.msg)}
    <p class="hint">Who has what due, and what lands on a day someone can't work. Due dates are first cuts for editors (from the editing policy) and voiceover due dates; reassigning is done from the video as before.</p>
    <section class="panel" aria-labelledby="wl-h"><h2 id="wl-h">Workload</h2>
      ${v.loads.length > 1 || v.loads[0]?.next14 ? `<div class="tablewrap"><table class="tbl"><thead><tr><th>Person</th><th>Overdue</th><th>Next 7 days</th><th>Next 14 days</th><th>Off, next 14 days</th></tr></thead><tbody>${loadRows}</tbody></table></div>` : `<div class="empty">No assignments yet.</div>`}
    </section>
    <section class="panel" aria-labelledby="cf-h"><h2 id="cf-h">Conflicts ${v.conflicts.length ? `<span class="pill late">${v.conflicts.length}</span>` : ""}</h2>${conflictList}</section>
    <section class="panel" aria-labelledby="av-h"><h2 id="av-h">Availability</h2>
      <p class="hint">Only the dates: no reasons are kept. A window for someone counts against their work once they're linked to their editor name or narrator profile (Settings → Security → people).</p>
      ${winRows ? `<div class="tablewrap"><table class="tbl"><thead><tr><th>Who</th><th>What</th><th>When</th><th class="hide-phone">From</th><th><span class="sr">Remove</span></th></tr></thead><tbody>${winRows}</tbody></table></div>` : `<div class="empty">No time off or unavailability coming up.</div>`}
      ${v.canManage ? `<form method="post" action="/people/availability" class="acctform">
        <label>Who <select name="personId">${options}</select></label>
        <label>What <select name="kind"><option value="time_off">Time off</option><option value="unavailable">Unavailable</option></select></label>
        <label>From <input type="date" name="startsOn" required min="${esc(v.today)}"></label>
        <label>To <input type="date" name="endsOn" required min="${esc(v.today)}"></label>
        <label>Confidence <select name="confidence"><option value="confirmed">Confirmed</option><option value="tentative">Tentative</option></select></label>
        <button class="btn small">Add</button></form>` : ""}
    </section>
    ${v.capacities?.length ? `<section class="panel" aria-labelledby="cp-h" id="capacity"><h2 id="cp-h">Capacity</h2>
      <p class="hint">How much each person can have due in a day, in units (a first cut is 2; revisions, thumbnails and finals ½; the rest 1). Empty uses the studio's ${v.studioCapacity ?? ""}. Someone not taking new work is never recommended; what they already have stays theirs.</p>
      <ul class="plain caplist">${v.capacities.map((c) => `<li><b>${esc(c.label)}</b>${c.roles.length ? ` <span class="sub">${esc(c.roles.join(", "))}</span>` : ` <span class="sub">no roles recorded</span>`}${c.accepting ? "" : ` <span class="pill soft">not taking new work</span>`}
        ${v.canManage ? `<form method="post" action="/people/${c.id}/capacity" class="acctform"><label>Units a day <input type="number" name="capacity" min="${PERSON_CAPACITY_BOUNDS.min}" max="${PERSON_CAPACITY_BOUNDS.max}" step="${PERSON_CAPACITY_BOUNDS.step}" value="${c.capacity ?? ""}" placeholder="${v.studioCapacity ?? ""}"></label>
          <label class="check"><input type="checkbox" name="accepting" value="1"${c.accepting ? " checked" : ""}> Taking new work</label><button class="clear secondary">Save</button></form>` : ""}</li>`).join("")}</ul>
    </section>` : ""}`);
}

const FORMAT_LABEL: Record<string, string> = { reading: "Reading", bits: "Bits", gaming: "Gaming", other: "Other" };

export interface ShortsView {
  reserve: ReserveRow[];
  items: Array<{ id: number; channel: string; title: string; state: string; slotDate: string | null; batchId?: number | null }>;
  channels: string[];
  batches?: ShortBatch[];
  warnDays: number;
  channel: string | null;
  msg?: string;
}

export function renderShorts(s: Shell, v: ShortsView): string {
  const states = SHORT_STATES.filter((x) => x !== "posted" && x !== "unsuitable");
  const rows = v.reserve.map((r) => `<tr>
      <td><a href="/production/shorts?channel=${encodeURIComponent(r.channel)}"><b>${esc(r.channel)}</b></a></td>
      <td><b>${r.ready}</b></td><td class="hide-phone">${r.inProgress || "—"}</td><td class="hide-phone">${r.perDay ?? "—"}</td>
      <td>${r.tone === "short" ? `<span class="pill late">⚠ ${r.daysCovered} day${r.daysCovered === 1 ? "" : "s"}</span>` : r.tone === "unknown" ? `<span class="pill soft">no posting history</span>` : `${r.daysCovered} days`}</td></tr>`).join("");
  const stateSelect = (id: number, cur: string) => `<form method="post" action="/production/shorts/${id}/state" class="inline"><label class="sr" for="st${id}">State</label><select id="st${id}" name="state" data-autosubmit>${SHORT_STATES.map((k) => `<option value="${k}"${k === cur ? " selected" : ""}>${esc(SHORT_LABEL[k])}</option>`).join("")}</select></form>`;
  const batches = v.batches ?? [];
  const batchSelect = (i: { id: number; channel: string; batchId?: number | null }) => {
    const mine = batches.filter((b) => b.channel === i.channel && (b.state === "planned" || b.state === "active" || b.id === i.batchId));
    if (!mine.length) return `<span class="sub">—</span>`;
    return `<form method="post" action="/production/shorts/${i.id}/batch" class="inline"><label class="sr" for="bt${i.id}">Batch</label><select id="bt${i.id}" name="batch" data-autosubmit><option value="">None</option>${mine.map((b) => `<option value="${b.id}"${b.id === i.batchId ? " selected" : ""}>${esc(b.title || FORMAT_LABEL[b.format] || b.format)}</option>`).join("")}</select><noscript><button class="linkbtn">Set</button></noscript></form>`;
  };
  const batchPanel = `<section class="panel" aria-labelledby="bt-h" id="batches"><h2 id="bt-h">Batches <span class="n">${batches.length}</span></h2>
    ${batches.length ? `<ul class="plain batches">${batches.map((b) => { const pr = batchProgress(b.target, b.states); return `<li><strong>${esc(b.title || FORMAT_LABEL[b.format] || b.format)}</strong> · ${esc(b.channel)} · ${esc(FORMAT_LABEL[b.format] ?? b.format)}${b.dueDate ? ` · due ${esc(usDate(b.dueDate))}` : ""}
      <div class="meter" role="img" aria-label="${pr.made} of ${b.target} made"><span style="width:${pr.pct}%"></span></div>
      <div class="sub">${pr.made} of ${b.target} made (${pr.ready} ready, ${pr.posted} posted)${pr.left ? ` · ${pr.left} to go` : " · target reached"}${b.states.length - pr.made > 0 ? ` · ${b.states.length - pr.made} in progress` : ""}</div>
      <form method="post" action="/production/shorts/batches/${b.id}/state" class="inline"><label class="sr" for="bs${b.id}">Batch state</label><select id="bs${b.id}" name="state" data-autosubmit>${["planned", "active", "done", "cancelled"].map((st) => `<option${st === b.state ? " selected" : ""}>${st}</option>`).join("")}</select><noscript><button class="linkbtn">Set</button></noscript></form></li>`; }).join("")}</ul>` : `<p class="sub">No batches yet. A batch is a planned run of Shorts (say, 20 Bits for next month); put each Short in one to track the run.</p>`}
    <details><summary class="linkbtn">Plan a batch</summary><form method="post" action="/production/shorts/batches" class="acctform">
      <label>Channel <select name="channel" required>${v.channels.map((c) => `<option${c === v.channel ? " selected" : ""}>${esc(c)}</option>`).join("")}</select></label>
      <label>Format <select name="format">${Object.entries(FORMAT_LABEL).map(([k, l]) => `<option value="${k}">${esc(l)}</option>`).join("")}</select></label>
      <label>Name <input name="title" maxlength="120" placeholder="e.g. February Bits"></label>
      <label>How many <input type="number" name="target" min="1" max="500" value="10" required></label>
      <label>Due <input type="date" name="due"></label>
      <button class="btn small">Plan batch</button></form>
      <p class="hint">Bits are about 110 words and 13–15 hand-made panels: no AI imagery (company policy).</p></details>
  </section>`;
  return layout("Shorts reserve", s, `${pageHeader("Shorts reserve", v.channel ? `<a class="clear secondary" href="/production/shorts">All channels</a>` : "")}
    ${flash(v.msg)}
    <p class="hint">Finished Shorts not yet given a slot, and how many days of posting they cover at each channel's pace over the last 28 days. Warns under ${v.warnDays} days (Settings → Production policies). Daily batch records and their counts stay as they are; individual Shorts are tracked here from now on, not invented for the past.</p>
    <section class="panel" aria-labelledby="rs-h"><h2 id="rs-h">Reserve</h2>
      ${rows ? `<div class="tablewrap"><table class="tbl"><thead><tr><th>Channel</th><th>Ready</th><th class="hide-phone">In progress</th><th class="hide-phone">Posted per day</th><th>Covers</th></tr></thead><tbody>${rows}</tbody></table></div>` : `<div class="empty">No Shorts tracked individually yet. Add them below as they're made.</div>`}
    </section>
    ${batchPanel}
    <section class="panel" aria-labelledby="sl-h"><h2 id="sl-h">${v.channel ? esc(v.channel) : "Shorts in the works"}</h2>
      ${v.items.length ? `<div class="tablewrap"><table class="tbl"><thead><tr><th>Short</th><th>Channel</th><th>State</th><th class="hide-phone">Batch</th></tr></thead><tbody>${v.items.map((i) => `<tr><td>${esc(i.title || "Untitled")}</td><td>${esc(i.channel)}</td><td>${stateSelect(i.id, i.state)}</td><td class="hide-phone">${batchSelect(i)}</td></tr>`).join("")}</tbody></table></div>` : `<div class="empty">None in the works.</div>`}
      <form method="post" action="/production/shorts" class="acctform">
        <label>Channel <select name="channel" required>${v.channels.map((c) => `<option${c === v.channel ? " selected" : ""}>${esc(c)}</option>`).join("")}</select></label>
        <label>Title <input name="title" maxlength="200" placeholder="Working title"></label>
        <label>State <select name="state">${states.map((k) => `<option value="${k}"${k === "ready" ? " selected" : ""}>${esc(SHORT_LABEL[k])}</option>`).join("")}</select></label>
        <button class="btn small">Add Short</button></form>
    </section>`);
}

export interface PoliciesView {
  today: string;
  policies: PolicyRow[];
  channels: string[];
  preview: { channel: string; upload: string; deadlines: Deadline[] } | null;
  msg?: string;
}

const valueText = (key: string, v: unknown) => {
  const o = v as { daysBefore?: number; time?: string };
  if (o && typeof o === "object" && "daysBefore" in o) return `${o.daysBefore} day${o.daysBefore === 1 ? "" : "s"} before, ${o.time} ET`;
  return key === "vo.edit_gate" ? (v === "approved" ? "approved VO only" : "submitted VO") : String(v);
};

export function renderPolicies(s: Shell, v: PoliciesView): string {
  const rows = v.policies.map((p) => `<tr class="${p.effectiveTo && p.effectiveTo < v.today ? "muted" : ""}">
      <td>${esc(POLICY_DEFS.find((d) => d.key === p.key)?.label ?? p.key)}</td><td>${esc(p.scope === "studio" ? "Whole studio" : `${p.scope}: ${p.scopeKey}`)}</td>
      <td>${esc(valueText(p.key, p.value))}</td><td>${esc(usDate(p.effectiveFrom))}${p.effectiveTo ? ` – ${esc(usDate(p.effectiveTo))}` : " on"}</td>
      <td>${p.effectiveTo ? "" : `<form method="post" action="/settings/policies/${p.id}/end" data-confirm="Stop this policy from tomorrow? Deadlines already past stay as they were."><button class="linkbtn">End</button></form>`}</td></tr>`).join("");
  const defaults = POLICY_DEFS.map((d) => `<li><b>${esc(d.label)}</b>: ${esc(valueText(d.key, d.fallback))} <span class="sub">${esc(d.describe)}</span></li>`).join("");
  return layout("Production policies", s, `${pageHeader("Production policies", `<a class="clear secondary" href="/settings">← Settings</a>`)}
    ${flash(v.msg)}
    <p class="hint">Rules for deliverable deadlines. The most specific wins (channel over category over the whole studio). A policy applies from its start date only: deadlines already set aren't recalculated. Times are New York time; a time that doesn't exist or happens twice on a clock-change day is flagged, not moved.</p>
    <section class="panel"><h2>Defaults</h2><ul class="plain">${defaults}</ul></section>
    <section class="panel"><h2>Policies</h2>${rows ? `<div class="tablewrap"><table class="tbl"><thead><tr><th>Rule</th><th>Applies to</th><th>Value</th><th>In force</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>` : `<div class="empty">None: the defaults above apply everywhere.</div>`}
      <form method="post" action="/settings/policies" class="acctform">
        <label>Rule <select name="key">${POLICY_DEFS.map((d) => `<option value="${d.key}">${esc(d.label)}</option>`).join("")}</select></label>
        <label>Applies to <select name="scope"><option value="studio">Whole studio</option><option value="channel">A channel</option><option value="category">A category</option></select></label>
        <label>Channel or category <input name="scopeKey" list="pol-ch" maxlength="80"></label><datalist id="pol-ch">${v.channels.map((c) => `<option>${esc(c)}</option>`).join("")}<option>stories</option><option>gaming</option></datalist>
        <label>Days before <input type="number" name="daysBefore" min="0" max="21" value="1"></label>
        <label>Time (ET) <input type="time" name="time" value="12:00"></label>
        <label>Or value <input name="value" placeholder="e.g. approved, or 3" maxlength="20"></label>
        <label>From <input type="date" name="effectiveFrom" value="${esc(v.today)}" min="${esc(v.today)}" required></label>
        <button class="btn small">Add policy</button></form>
    </section>
    <section class="panel"><h2>Preview</h2>
      <form method="get" action="/settings/policies" class="acctform"><label>Channel <select name="channel">${v.channels.map((c) => `<option${c === v.preview?.channel ? " selected" : ""}>${esc(c)}</option>`).join("")}</select></label><label>Upload day <input type="date" name="upload" value="${esc(v.preview?.upload ?? v.today)}"></label><button class="btn small ghost">Show deadlines</button></form>
      ${v.preview ? `<ul class="plain">${v.preview.deadlines.map((d) => `<li><b>${esc(d.label)}</b>: ${esc(d.et || "—")} <span class="sub">${esc(d.ist)}</span>${d.problem ? ` <span class="pill warn">${esc(d.problem)}</span>` : ""}</li>`).join("")}</ul>` : ""}
    </section>`);
}

/** Identity reconciliation (/people/reconcile): names on the board → people, decided by a person. */
export interface ReconcileView {
  rows: Array<AliasRow & { suggestions: MatchSuggestion[]; ambiguous: boolean; personLabel: string | null }>;
  people: Array<{ id: number; label: string }>;
  channels: Array<{ name: string; rows: number; becomes: string | null }>;
  canManage: boolean;
  msg?: string;
}
export function renderReconcile(s: Shell, v: ReconcileView): string {
  const open = v.rows.filter((r) => !r.decidedAt);
  const decided = v.rows.filter((r) => r.decidedAt);
  const choose = (r: ReconcileView["rows"][number]) => v.canManage ? `<form method="post" action="/people/reconcile/decide" class="acctform rec-form">
      <input type="hidden" name="alias" value="${esc(r.alias)}">
      <label>Who is ${esc(r.alias)}? <select name="person" required><option value="">Choose…</option>
        ${r.suggestions.map((m) => `<option value="${m.personId}">${esc(m.label)} (${m.strength === "exact" ? "same name" : "similar name"})</option>`).join("")}
        ${r.suggestions.length ? "<option disabled>──────</option>" : ""}
        ${v.people.filter((p) => !r.suggestions.some((m) => m.personId === p.id)).map((p) => `<option value="${p.id}">${esc(p.label)}</option>`).join("")}
        <option value="none">Not someone on the team</option></select></label>
      <button class="btn small">Link</button></form>` : "";
  const openRows = open.map((r) => `<li class="rec-item"><div class="t"><b>${esc(r.alias)}</b> <span class="sub">${r.uses} assignment${r.uses === 1 ? "" : "s"}</span></div>
      <div class="why">${r.suggestions.length ? `${r.ambiguous ? `<span class="pill warn">more than one match</span> ` : "Could be "}${r.suggestions.map((m) => esc(m.label)).join(", ")}` : "No similar name on the team list."}</div>
      ${choose(r)}</li>`).join("");
  const decidedRows = decided.map((r) => `<tr><td>${esc(r.alias)}</td><td>${r.personId ? esc(r.personLabel ?? `Person ${r.personId}`) : "Not on the team"}</td>
      <td class="sub">${esc(r.decidedBy ?? "")}${r.decidedAt ? ` · ${esc(usDate(r.decidedAt.toISOString().slice(0, 10)))}` : ""}</td>
      <td>${v.canManage ? `<form method="post" action="/people/reconcile/reopen" class="inline"><input type="hidden" name="alias" value="${esc(r.alias)}"><button class="linkbtn">Undo</button></form>` : ""}</td></tr>`).join("");
  const chan = v.channels.map((c) => `<tr><td>${esc(c.name)}</td><td>${c.rows}</td><td>${c.becomes ? `renamed to <b>${esc(c.becomes)}</b>` : `<span class="sub">not in the rename history</span>`}</td></tr>`).join("");
  return layout("Who's who", s, `${pageHeader("Who's who", `<a class="clear secondary" href="/people">← Team & workload</a>`)}
    ${v.msg ? `<p class="flash" role="status">${esc(v.msg)}</p>` : ""}
    <section class="panel"><h2>Names to match <span class="count">${open.length}</span></h2>
      <p class="hint">Editors are typed as free text on assignments. Link each name to the person it is, so their time off, workload and My assignments line up. Suggestions are only suggestions: nothing is linked until you choose, and you can undo it.</p>
      ${open.length ? `<ul class="plain rec-list">${openRows}</ul>` : `<div class="empty">Every name on the board is matched.</div>`}
    </section>
    ${decided.length ? `<section class="panel"><h2>Decided</h2><div class="tablewrap"><table class="rows"><thead><tr><th>Name</th><th>Is</th><th>Decided by</th><th></th></tr></thead><tbody>${decidedRows}</tbody></table></div></section>` : ""}
    <section class="panel"><h2>Channel names the board doesn't know</h2>
      <p class="hint">Old or mistyped channel names still on videos or deliverables. A rename in Settings moves everything to the new name; anything left here needs a look in Settings → Channels.</p>
      ${chan ? `<div class="tablewrap"><table class="rows"><thead><tr><th>Name</th><th>Rows</th><th>History</th></tr></thead><tbody>${chan}</tbody></table></div>` : `<div class="empty">Every channel name is one the board knows.</div>`}
    </section>`);
}
