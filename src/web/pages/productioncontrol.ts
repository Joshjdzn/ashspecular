/**
 * Production Control: one workspace over the same records — a timeline of
 * upload days and deadlines, a kanban by lifecycle stage, channel coverage,
 * and bottlenecks — with shared filters. Nothing here is a copy: every card
 * and mark is a record, and changes go through the existing scheduling logic
 * (Calendar, with preview and Undo) or the stage form on each video.
 */
import { CATEGORIES, CHANNELS } from "../../catalog.js";
import type { LifecycleRecord } from "../../db/lifecycle.js";
import { ORG_TZ, dateIn, usDate } from "../../parse/derive.js";
import { esc } from "../html.js";
import { channelColour, layout, pageHeader, type Shell } from "../page.js";
import { BOARD_COLUMNS, MILESTONES, SCRIPT_REVIEW_STAGES, columnOf, type MilestoneView } from "../lifecycle.js";
import type { ChannelHealth } from "../production.js";

export type ControlView = "timeline" | "kanban" | "coverage" | "bottlenecks";
export interface ControlFilters { view: ControlView; channel: string; category: string; assignee: string; from: string; to: string; column: string; /** A channel-limited account: only these in the channel filter. */ only?: string[] | null }

const dayN = (d: string) => Date.parse(`${d}T12:00:00Z`) / 86_400_000;
const md = (d: string) => usDate(d).replace(/\/\d{4}$/, "");

function filterBar(f: ControlFilters): string {
  const q = (v: ControlView) => { const { only: _only, ...rest } = f; return `/production/control?${new URLSearchParams({ ...rest, view: v }).toString()}`; };
  return `<nav class="viewtabs" aria-label="Views">${(["timeline", "kanban", "coverage", "bottlenecks"] as ControlView[]).map((v) => `<a href="${esc(q(v))}"${f.view === v ? ' aria-current="page"' : ""}>${v[0]!.toUpperCase()}${v.slice(1)}</a>`).join("")}</nav>
  <form class="filters" method="get" action="/production/control">
    <input type="hidden" name="view" value="${esc(f.view)}">
    <select name="category" aria-label="Category" data-autosubmit><option value="">All categories</option>${CATEGORIES.map((c) => `<option value="${c.id}"${c.id === f.category ? " selected" : ""}>${esc(c.label)}</option>`).join("")}</select>
    <select name="channel" aria-label="Channel" data-autosubmit><option value="">All channels</option>${CHANNELS.filter((c) => (!f.category || c.category === f.category) && (!f.only || f.only.includes(c.name))).map((c) => `<option${c.name === f.channel ? " selected" : ""}>${esc(c.name)}</option>`).join("")}</select>
    <select name="column" aria-label="Stage" data-autosubmit><option value="">Any stage</option>${BOARD_COLUMNS.map((c) => `<option value="${c.id}"${c.id === f.column ? " selected" : ""}>${esc(c.label)}</option>`).join("")}</select>
    <input name="assignee" value="${esc(f.assignee)}" placeholder="Person" aria-label="Assignee" size="10">
    <label class="sub">from <input type="date" name="from" value="${esc(f.from)}"></label><label class="sub">to <input type="date" name="to" value="${esc(f.to)}"></label>
    <button class="btn small">Apply</button> <a class="linkbtn" href="/production/control?view=${esc(f.view)}">Reset</a>
  </form>`;
}

function timeline(list: LifecycleRecord[], f: ControlFilters): string {
  const today = dateIn(ORG_TZ);
  const span = Math.max(1, dayN(f.to) - dayN(f.from));
  const pos = (d: string) => `${Math.min(100, Math.max(0, ((dayN(d) - dayN(f.from)) / span) * 100))}%`;
  const channels = [...new Set(list.map((r) => r.channel ?? "—"))];
  const ticks = Array.from({ length: Math.min(8, span + 1) }, (_, i) => Math.round((i * span) / Math.min(7, span)));
  const fromN = dayN(f.from);
  const label = (n: number) => md(new Date((fromN + n) * 86_400_000).toISOString().slice(0, 10));
  return `<section class="panel" aria-labelledby="tl-h"><h2 id="tl-h">Timeline <span class="sub">${esc(md(f.from))} → ${esc(md(f.to))}</span></h2>
    <p class="hint">Each channel's videos by upload day (filled), their VO deadline (outlined) and anything late (red). Open one to change its stages; move upload days on the Calendar (preview and Undo included).</p>
    <div class="timeline" role="table" aria-label="Production timeline">
      <div class="tl-scale" role="row"><span role="columnheader">Channel</span><div class="days">${ticks.map((n) => `<span style="left:${(n / span) * 100}%">${esc(label(n))}</span>`).join("")}${today >= f.from && today <= f.to ? `<span style="left:${pos(today)};color:var(--yellow)">today</span>` : ""}</div></div>
      ${channels.map((ch) => {
        const mine = list.filter((r) => (r.channel ?? "—") === ch);
        return `<div class="tl-row" role="row"><a role="rowheader" href="/channel/${encodeURIComponent(ch)}" class="sub">${esc(ch)}</a><div class="lane" style="--ch:${channelColour(ch)}">${mine.map((r) => {
          const late = r.air! < today && !r.facts.uploaded;
          const vo = r.voDue ? dateIn(ORG_TZ, r.voDue) : null;
          return `${vo && vo >= f.from && vo <= f.to ? `<span class="tl-mark vo" style="left:${pos(vo)}" title="VO due ${esc(usDate(vo))}: ${esc(r.title ?? "")}">VO</span>` : ""}<a class="tl-mark air${late ? " late" : ""}" style="left:${pos(r.air!)}" href="/production/video/${r.id}" title="${esc(`${r.title ?? r.code ?? "Untitled"} · airs ${usDate(r.air!)}${late ? " · late" : ""}`)}">${esc((r.code ?? r.title ?? "").slice(0, 10))}</a>`;
        }).join("")}</div></div>`;
      }).join("") || `<div class="empty">Nothing scheduled in this range.</div>`}
    </div>
    <details><summary class="sub">The same as a list</summary><div class="tablewrap"><table class="tbl"><thead><tr><th>Airs</th><th>Video</th><th>Channel</th><th>VO due</th><th>Stage</th></tr></thead><tbody>${list.map((r) => `<tr><td>${esc(usDate(r.air!))}</td><td><a href="/production/video/${r.id}">${esc(r.title ?? r.code ?? "Untitled")}</a></td><td>${esc(r.channel ?? "")}</td><td>${r.voDue ? esc(usDate(dateIn(ORG_TZ, r.voDue))) : "—"}</td><td>${esc(BOARD_COLUMNS.find((c) => c.id === columnOf(r.views, r.facts))!.label)}</td></tr>`).join("")}</tbody></table></div></details>
  </section>`;
}

function kanban(list: LifecycleRecord[]): string {
  const cols = BOARD_COLUMNS.map((c) => ({ ...c, items: list.filter((r) => columnOf(r.views, r.facts) === c.id) }));
  const today = dateIn(ORG_TZ);
  return `<section class="panel" aria-labelledby="kb-h"><h2 id="kb-h">By stage</h2>
    <p class="hint">Columns follow each video's lifecycle. To move one, open it and set its stage (works by touch and keyboard); stages the board never tracked for older videos say "not tracked" rather than pretending.</p>
    <div class="kanban">${cols.map((c) => `<div class="kcol" aria-label="${esc(c.label)}"><h3>${esc(c.label)} <span>${c.items.length}</span></h3>${c.items.slice(0, 60).map((r) => {
      const blocked = r.views.filter((v) => v.state === "blocked");
      return `<a class="kcard" href="/production/video/${r.id}" style="--ch:${channelColour(r.channel)}"><div class="t">${esc(r.title ?? r.code ?? "Untitled")}</div>
        <div class="m"><span>${esc(r.channel ?? "")}</span><span${r.air! < today && !r.facts.uploaded ? ' style="color:var(--late)"' : ""}>airs ${esc(md(r.air!))}</span>${r.editor ? `<span>✂ ${esc(r.editor)}</span>` : ""}${r.narrator ? `<span>🎙 ${esc(r.narrator)}</span>` : ""}${blocked.length ? `<span class="pill block">blocked</span>` : ""}</div></a>`;
    }).join("")}${c.items.length > 60 ? `<div class="sub">+${c.items.length - 60} more — narrow the filters</div>` : ""}</div>`).join("")}</div>
  </section>`;
}

function coverage(channels: ChannelHealth[]): string {
  return `<section class="panel"><h2>Channel coverage</h2>
    <p class="hint">Days of uploads lined up per channel, from each channel's cadence and lead time. A channel resting or without a target isn't listed.</p>
    <div class="tablewrap"><table class="tbl"><thead><tr><th>Channel</th><th>Every</th><th>Lined up</th><th>Next empty upload</th><th>Assign by</th><th>State</th></tr></thead><tbody>${channels.map((c) => `<tr><td><a href="/channel/${encodeURIComponent(c.channel)}">${esc(c.channel)}</a></td><td>${c.every}d</td><td>${c.covered}d</td><td>${c.first ? esc(usDate(c.first.date)) : "—"}</td><td>${c.first ? esc(usDate(c.first.recommended)) : "—"}</td><td><span class="pill ${c.health === "overdue" ? "late" : c.health === "now" ? "warn" : c.health === "soon" ? "soft" : "ok"}">${esc(c.health)}</span>${c.estimates.length ? ` <span class="sub" title="${esc(c.estimates.join("; "))}">estimated</span>` : ""}</td></tr>`).join("")}</tbody></table></div>
    <p><a class="clear secondary" href="/">Coverage timeline on the Dashboard →</a></p></section>`;
}

function bottlenecks(list: LifecycleRecord[]): string {
  const today = dateIn(ORG_TZ);
  const rows: Array<{ r: LifecycleRecord; what: string; tone: string }> = [];
  for (const r of list) {
    if (r.facts.uploaded) continue;
    const blocked = r.views.filter((v) => v.state === "blocked");
    for (const b of blocked) rows.push({ r, what: `${b.def.label}: blocked`, tone: "block" });
    const waiting = r.views.filter((v) => (v.state === "active" || v.state === "pending") && v.provenance === "tracked" && v.dueAt && v.dueAt.getTime() < Date.now());
    for (const w of waiting) rows.push({ r, what: `${w.def.label}: past its deadline`, tone: "late" });
    const edit = r.views.find((v) => v.def.id === "edit_assigned")!;
    const daysLeft = dayN(r.air!) - dayN(today);
    if (edit.state !== "done" && daysLeft <= 6 && daysLeft >= -3) rows.push({ r, what: `No editor, ${daysLeft < 0 ? `${-daysLeft} day(s) past its day` : `${daysLeft} day(s) to air`}`, tone: daysLeft < 0 ? "late" : "warn" });
    if (r.facts.noScript) rows.push({ r, what: "No script yet", tone: daysLeft <= 8 ? "late" : "warn" });
  }
  return `<section class="panel"><h2>Bottlenecks <span class="n">${rows.length}</span></h2>
    ${rows.length ? `<ul class="inbox">${rows.map((x) => `<li class="${x.tone}"><div><div class="t"><a href="/production/video/${x.r.id}">${esc(x.r.title ?? x.r.code ?? "Untitled")}</a></div><div class="why">${esc(x.what)}</div><div class="meta">${esc(x.r.channel ?? "")} · airs ${esc(usDate(x.r.air!))}</div></div></li>`).join("")}</ul>` : `<div class="empty">No bottlenecks in this range.</div>`}</section>`;
}

export function renderControl(shell: Shell, list: LifecycleRecord[], f: ControlFilters, channels: ChannelHealth[]): string {
  const shown = f.column ? list.filter((r) => columnOf(r.views, r.facts) === f.column) : list;
  const body = f.view === "kanban" ? kanban(shown) : f.view === "coverage" ? coverage(channels.filter((c) => (!f.channel || c.channel === f.channel) && (!f.category || CHANNELS.find((x) => x.name === c.channel)?.category === f.category))) : f.view === "bottlenecks" ? bottlenecks(shown) : timeline(shown, f);
  return layout("Production Control", shell, `${pageHeader("Production Control", `<a class="clear secondary" href="/production">How the plan works</a>`)}${filterBar(f)}${body}`);
}

const STATE_CLASS: Record<string, string> = { done: "done", active: "active", blocked: "blocked", "not-tracked": "unknown", pending: "", skipped: "unknown" };

export function renderVideoStages(shell: Shell, r: LifecycleRecord, review: Map<string, { state: string; note: string }>, saved: string, extra = ""): string {
  const groups = [...new Set(MILESTONES.map((m) => m.group))];
  const row = (v: MilestoneView) => `<tr><td>${esc(v.def.label)}</td><td><span class="stage ${STATE_CLASS[v.state]}${v.provenance === "inferred" ? " inferred" : ""}">${esc(v.state === "not-tracked" ? "not tracked" : v.state)}</span> <span class="sub">${esc(v.provenance)}</span>${v.waitingOn.length ? `<div class="sub">waits on ${esc(v.waitingOn.map((w) => MILESTONES.find((m) => m.id === w)!.label).join(", "))}</div>` : ""}</td>
    <td>${esc(v.assignee ?? "")}${v.dueAt ? `<div class="sub">due ${esc(usDate(dateIn(ORG_TZ, v.dueAt)))}</div>` : ""}</td>
    <td><form method="post" action="/production/video/${r.id}/stage" class="acctform" style="margin:0"><input type="hidden" name="milestone" value="${v.def.id}">
      <select name="state" aria-label="State of ${esc(v.def.label)}">${["pending", "active", "done", "blocked", "skipped"].map((s) => `<option${s === v.state ? " selected" : ""}>${s}</option>`).join("")}</select>
      <input name="assignee" placeholder="who" aria-label="Who" size="8" value="${esc(v.provenance === "tracked" ? v.assignee ?? "" : "")}"><input type="date" name="due" aria-label="Due"><button class="btn small">Set</button></form></td></tr>`;
  return layout("Stages", shell, `${pageHeader(r.title ?? r.code ?? "Video", `<a class="clear secondary" href="/r/${r.id}">Video page</a> <a class="clear secondary" href="/production/control">← Production</a>`)}
    ${saved ? `<p class="flash" role="status">${esc(saved)}</p>` : ""}
    <p class="hint">${esc(r.channel ?? "")}${r.air ? ` · airs ${esc(usDate(r.air))}` : ""}. <b>known</b> = already recorded by the board, <b>inferred</b> = implied by a later step, <b>not tracked</b> = never recorded for this video (never counted as late), <b>tracked</b> = set here. Stages can run in parallel: a thumbnail doesn't wait for the edit.</p>
    ${groups.map((g) => `<section class="panel"><h2>${esc(g[0]!.toUpperCase() + g.slice(1))}</h2><div class="tablewrap"><table class="tbl"><thead><tr><th>Milestone</th><th>State</th><th>Who / due</th><th>Change</th></tr></thead><tbody>${r.views.filter((v) => v.def.group === g).map(row).join("")}</tbody></table></div>
      ${g === "script" ? `<h3>Script review</h3><div class="stages">${SCRIPT_REVIEW_STAGES.map((s) => { const st = review.get(s.id)?.state ?? "pending"; return `<form method="post" action="/production/video/${r.id}/review" class="inline"><input type="hidden" name="stage" value="${s.id}"><select name="state" data-autosubmit aria-label="${esc(`${s.id}. ${s.label}`)}" class="stage ${st === "passed" ? "done" : st === "changes" ? "blocked" : st === "skipped" ? "unknown" : ""}">${["pending", "passed", "changes", "skipped"].map((x) => `<option value="${x}"${x === st ? " selected" : ""}>${esc(`${s.id}. ${s.label}`)}: ${x}</option>`).join("")}</select></form>`; }).join("")}</div>${(() => { const notes = SCRIPT_REVIEW_STAGES.filter((s) => review.get(s.id)?.note); return notes.length ? `<ul class="plain reviewnotes">${notes.map((s) => `<li><b>${esc(`${s.id}. ${s.label}`)}</b> (${esc(review.get(s.id)!.state)}): ${esc(review.get(s.id)!.note)}</li>`).join("")}</ul>` : ""; })()}<form method="post" action="/production/video/${r.id}/review" class="acctform reviewnote"><label>Stage <select name="stage">${SCRIPT_REVIEW_STAGES.map((s) => `<option value="${s.id}">${esc(`${s.id}. ${s.label}`)}</option>`).join("")}</select></label><label>Result <select name="state"><option value="changes">Changes needed</option><option value="passed">Passed</option><option value="pending">Pending</option><option value="skipped">Skipped</option></select></label><label>Note <input name="note" maxlength="500" placeholder="What to change" required></label><button class="btn small">Save note</button></form><p class="hint">The studio's review stages; skip any a video doesn't need.</p>` : ""}
    </section>`).join("")}${extra}`);
}
