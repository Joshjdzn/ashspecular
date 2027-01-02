/**
 * The production queue and the coverage timeline: on the dashboard (the
 * next video to assign, the next few, every channel's coverage) and in full
 * on /production, with each channel's lead time and the margin setting.
 * Everything comes from one ProductionView (productiondata.ts), so the
 * dashboard, this page and My Day's Focus say the same thing.
 */
import { SCRIPT_OPEN } from "../csp.js";
import { esc, safeUrl } from "../html.js";
import { CHANNELS } from "../../catalog.js";
import { CLOSE, TOO_CLOSE, type TitleMatch } from "../titlecheck.js";
import { type Shell, channelColour, layout, pageHeader } from "../page.js";
import { usDate } from "../../parse/derive.js";
import { daysBetween } from "../cadence.js";
import { LEAD_BOUNDS } from "../targets.js";
import { TURNAROUND_BOUNDS } from "../../narration/rules.js";
import {
  CELL_LABEL, CELL_STATES, type EditJob, HEALTH_LABEL, MARGIN_BOUNDS, QUEUE_FILTERS, type QueueFilter, filtersOf, type Health, type Lead, type QueueItem, type Risk, type Slot, dayName, standing,
} from "../production.js";
import type { ProductionView, TimelineRow } from "../productiondata.js";

const days = (n: number) => `${n} day${n === 1 ? "" : "s"}`;
const short = (channel: string) => channel.replace(/^Specular /, "");
const chanHref = (channel: string) => `/channel/${encodeURIComponent(channel)}`;
const inText = (n: number) => (n === 0 ? "today" : n === 1 ? "tomorrow" : n < 0 ? `${days(-n)} ago` : `in ${days(n)}`);

/** The link that opens the Assign form for an empty upload, filled in. */
export function assignHref(s: Pick<Slot, "channel" | "date" | "code">): string {
  const q = new URLSearchParams({ channel: s.channel, date: s.date, ...(s.code ? { code: s.code } : {}) });
  return `/assign?${q.toString().replace(/&/g, "&amp;")}`;
}

/** How a lead time adds up, each estimated part marked: "VO 6 + narrator 3 (assumed) + prep 2 (default)". */
export function leadParts(l: Lead): string {
  return [`VO ${l.vo}`, l.narrator || l.narratorAssumed ? `narrator ${l.narrator}${l.narratorAssumed ? " (assumed)" : ""}` : "", `prep ${l.prep}${l.prepDefault ? " (default)" : ""}`].filter(Boolean).join(" + ");
}
const estTag = (estimates: string[]) => (estimates.length ? `<span class="pqest" title="${esc(estimates.join(" "))}">Estimate</span>` : "");

/** The settings the plan is missing, and where to set them: shown until they're all set. */
export function setupNote(v: ProductionView): string {
  const { defaultPrep, noTurnaround } = v.plan.setup;
  if (!defaultPrep.length && !noTurnaround.length) return "";
  const list = (xs: string[]) => esc(xs.map(short).join(", "));
  return `<div class="pqsetup"><b>Some lead times are estimates.</b>${
    noTurnaround.length ? ` <span>Narrator turnaround not set for ${list(noTurnaround)}: a turnaround is assumed (the longest any narrator has, at least ${days(TURNAROUND_BOUNDS.fallback)}), so these are never ranked as less urgent than they might be. <a href="/narration#narrators">Set it on each narrator's profile</a>.</span>` : ""
  }${
    defaultPrep.length ? ` <span>Prep days not set for ${defaultPrep.length === v.plan.channels.length ? "any channel" : list(defaultPrep)}: the default ${days(LEAD_BOUNDS.fallback)} is used. <a href="/settings#colours">Set them in Settings → Channels</a>.</span>` : ""
  }</div>`;
}

const pill = (h: Health, text = HEALTH_LABEL[h]) => `<span class="pqpill h-${h}">${esc(text)}</span>`;

/** What needs you, in a line: overdue and due-now assignments, and videos at risk. */
export function attentionLine(v: ProductionView): string {
  const q = v.plan.queue;
  const due = q.filter((x): x is Slot => x.kind === "slot" && (x.health === "overdue" || x.health === "now"));
  const risky = q.filter((x): x is Risk => x.kind === "risk" && (x.health === "overdue" || x.health === "now"));
  const edits = q.filter((x): x is EditJob => x.kind === "edit" && (x.voIn || x.health === "overdue" || x.health === "now"));
  const names = (xs: QueueItem[]) => [...new Set(xs.map((x) => short(x.channel)))].join(", ");
  const parts = [
    due.length ? `<b>${due.length} script${due.length === 1 ? "" : "s"} to assign now</b> (${esc(names(due))})` : "",
    edits.length ? `<b>${edits.length} video${edits.length === 1 ? "" : "s"} to give an editor</b> (${esc(names(edits))})` : "",
    risky.length ? `<b>${risky.length} video${risky.length === 1 ? "" : "s"} at risk</b> (${esc(names(risky))})` : "",
  ].filter(Boolean);
  return parts.length ? parts.join(" · ") : v.plan.next ? `Nothing needs you yet. Next: ${esc(short(v.plan.next.channel))} by ${esc(dayName(v.plan.next.recommended))}.` : "Nothing to assign: every channel's uploads are lined up.";
}

const whyList = (reasons: string[]) => `<ul class="pqwhy">${reasons.map((r) => `<li>${esc(r)}</li>`).join("")}</ul>`;

function featured(s: Slot, today: string, margin: number): string {
  const fact = (dt: string, dd: string, sub = "") => `<div><dt>${esc(dt)}</dt><dd>${dd}${sub ? `<small>${esc(sub)}</small>` : ""}</dd></div>`;
  const buffer = s.buffer < 0 ? `<span class="neg">${esc(days(-s.buffer))} over</span>` : esc(days(s.buffer));
  return `<article class="pqfeat h-${s.health}" style="--ch:${channelColour(s.channel)}">
    <div class="pqtop"><span class="pqlbl">Assign script</span>${pill(s.health)}</div>
    <a class="pqch" href="${chanHref(s.channel)}" title="Open ${esc(s.channel)}"><i></i>${esc(s.channel)}</a>
    <p class="pqline">${s.code ? `<b>${esc(s.code)}</b> · ` : ""}uploads <b>${esc(dayName(s.date))}</b> · ${esc(inText(s.inDays))}${s.needsNarrator ? ` · <span class="pqwarn">no narrator confirmed</span>` : ""}</p>
    <dl class="pqfacts">
      ${fact("Assign by", esc(dayName(s.recommended)), s.recommended < today ? "recommended, passed" : "recommended")}
      ${fact("Latest safe", esc(dayName(s.latest)), inText(s.buffer))}
      ${fact("Buffer", buffer, s.buffer < 0 ? "past the latest safe day" : `to the latest safe day · margin ${days(margin)}`)}
      ${fact("Lead time", `${esc(days(s.lead.total))}${estTag(s.estimates)}`, leadParts(s.lead))}
      ${fact("Last lined up", esc(dayName(s.after)), s.covered ? `${days(s.covered)} from today` : "nothing ahead of today")}
      ${fact("Cadence", `every ${esc(days(s.every))}`)}
    </dl>
    <div class="pqacts">
      <a class="clear" href="${assignHref(s)}">Assign script${s.code ? ` · ${esc(s.code)}` : ""}</a>
      <a class="clear secondary" href="${chanHref(s.channel)}">Open ${esc(short(s.channel))}</a>
      <a class="clear secondary" href="/day/${s.date}">Open ${esc(usDate(s.date).replace(/\/\d{4}$/, ""))}</a>
    </div>
    <details class="pqwhyd" data-keep="q-why"><summary>Why this one first?</summary>${whyList(s.reasons)}</details>
  </article>`;
}

/**
 * Assign video: who's editing it, typed (with the editors used before
 * offered), and the button. A form, so it works without scripts.
 */
/** Assign video's place for a video whose VO isn't in yet: no editor box, just what it's waiting on. */
export const waitingOnVo = `<span class="pqwait" title="A video goes to an editor once its VO is in: recorded, or the narrator's submitted">Waiting on the VO</span>`;

export function assignVideoForm(id: number, editors: string[], back: string): string {
  const list = `ed-${id}`;
  return `<form method="post" action="/assign-video/${id}" class="pqedit"><input type="hidden" name="back" value="${esc(back)}">
    <input type="text" name="editor" required maxlength="80" placeholder="Editor" list="${list}" aria-label="Who's editing it" autocomplete="off">
    <datalist id="${list}">${editors.map((e) => `<option value="${esc(e)}">`).join("")}</datalist>
    <button class="clear">Assign video</button></form>`;
}

/** One queue item as a row: what, when, how it stands; open it for why, and what to do. */
function queueRow(x: QueueItem, editors: string[]): string {
  const f = `data-f="${filtersOf(x).join(" ")}"`;
  if (x.kind === "edit") {
    return `<div class="pqrow pqvideo h-${x.health}" ${f} style="--ch:${channelColour(x.channel)}"><div class="pqvin">
        <i class="pqbar"></i>
        <span class="pqwhat"><b>${esc(short(x.channel))}</b> <a class="pqtitle" href="/r/${x.id}">${esc(x.title)}</a><small>${x.voIn ? `<span class="pqissue ok">VO in</span>` : `<span class="pqissue">VO not in yet</span>`} uploads ${esc(dayName(x.airDate))}</small></span>
        <span class="pqwhen"><b>${esc(standing(x))}</b><small>by ${esc(dayName(x.by))}</small></span>
        ${x.voIn ? assignVideoForm(x.id, editors, "/#queue") : waitingOnVo}
      </div><details class="pqwhyd" data-keep="q-ew-${x.id}"><summary>Why now?</summary>${whyList(x.reasons)}</details></div>`;
  }
  if (x.kind === "slot") {
    return `<details class="pqrow h-${x.health}" ${f} data-keep="q-s-${esc(x.channel)}-${x.date}" style="--ch:${channelColour(x.channel)}"><summary>
        <i class="pqbar"></i>
        <span class="pqwhat"><b>${esc(short(x.channel))}</b>${x.code ? ` <span class="pqcode">${esc(x.code)}</span>` : ""}<small>uploads ${esc(dayName(x.date))} · ${esc(inText(x.inDays))}</small></span>
        <span class="pqwhen"><b>${esc(standing(x))}</b><small>latest ${esc(dayName(x.latest))}${x.estimates.length ? " · estimate" : ""}</small></span>
        ${pill(x.health)}
      </summary>
      <div class="pqbody">${whyList(x.reasons)}
        <div class="pqacts"><a class="clear" href="${assignHref(x)}">Assign script${x.code ? ` · ${esc(x.code)}` : ""}</a><a class="clear secondary" href="${chanHref(x.channel)}">Open ${esc(short(x.channel))}</a><a class="clear secondary" href="/day/${x.date}">Open ${esc(usDate(x.date).replace(/\/\d{4}$/, ""))}</a></div>
      </div></details>`;
  }
  return `<details class="pqrow risk h-${x.health}" ${f} data-keep="q-r-${x.id}" style="--ch:${channelColour(x.channel)}"><summary>
      <i class="pqbar"></i>
      <span class="pqwhat"><b>${esc(short(x.channel))}</b> <span class="pqtitle">${esc(x.title)}</span><small>${x.issues.map((i) => `<span class="pqissue">${esc(i)}</span>`).join("")} uploads ${esc(dayName(x.airDate))}</small></span>
      <span class="pqwhen"><b>${esc(standing(x))}</b><small>by ${esc(dayName(x.by))}</small></span>
      ${pill(x.health, x.health === "overdue" ? "Overdue" : x.health === "now" ? "Sort now" : "At risk")}
    </summary>
    <div class="pqbody">${whyList(x.reasons)}<div class="pqacts"><a class="clear" href="/r/${x.id}">Open the video</a><a class="clear secondary" href="${chanHref(x.channel)}">Open ${esc(short(x.channel))}</a></div></div></details>`;
}

/**
 * The production queue: the next video to assign as a card, then what's
 * next, most urgent first; `limit` rows show, the rest behind Show all.
 */
export function productionQueue(v: ProductionView | null, limit: number | null = 4, check = ""): string {
  if (!v) return "";
  const next = v.plan.next;
  const rest = v.plan.queue.filter((x) => x !== next);
  const shown = limit === null ? rest : rest.slice(0, limit);
  const more = limit === null ? [] : rest.slice(limit);
  const row = (x: QueueItem) => queueRow(x, v.editors);
  // One chip a kind, with how many: picking one shows only those (all of them, Show all opened).
  const count = (id: QueueFilter) => v.plan.queue.filter((x) => filtersOf(x).includes(id)).length;
  const chips = `<div class="pqfilters" role="group" aria-label="Show only">
    <button type="button" class="pqchip on" data-pick="all">All <span>${v.plan.queue.length}</span></button>
    ${QUEUE_FILTERS.map((q) => `<button type="button" class="pqchip" data-pick="${q.id}"${count(q.id) ? "" : " disabled"}>${esc(q.label)} <span>${count(q.id)}</span></button>`).join("")}
  </div>`;
  return `<section class="pq" aria-label="Production queue" id="queue" data-f="all">
    <div class="pqhead"><h2>Production queue</h2><p class="pqattn">${attentionLine(v)}</p>${limit !== null ? `<a class="clear secondary" href="/production">Schedule &amp; details</a>` : ""}</div>
    ${check}
    ${setupNote(v)}
    ${chips}
    ${next ? `<div class="pqfeatwrap">${featured(next, v.plan.today, v.plan.margin)}</div>` : `<div class="panel"><div class="empty">Every channel with an upload frequency has its uploads lined up past what the plan looks at.</div></div>`}
    ${shown.length ? `<div class="pqlist">${shown.map(row).join("")}</div>` : ""}
    ${more.length ? `<details class="pqmore" data-keep="q-more"><summary>Show all ${rest.length}</summary><div class="pqlist">${more.map(row).join("")}</div></details>` : ""}
    <p class="pqnone empty">Nothing of that kind right now.</p>
    ${SCRIPT_OPEN}(function(){var s=document.currentScript.parentNode,more=s.querySelector(".pqmore"),key="pq_filter";
      function pick(f){s.dataset.f=f;s.querySelectorAll(".pqchip").forEach(function(b){b.classList.toggle("on",b.dataset.pick===f);});
        if(more)more.open=f!=="all";var any=f==="all"||f==="script"&&s.querySelector(".pqfeatwrap")||s.querySelector('.pqrow[data-f~="'+f+'"]');s.classList.toggle("pqempty",!any);
        try{localStorage.setItem(key,f);}catch(e){}}
      s.querySelectorAll(".pqchip").forEach(function(b){b.addEventListener("click",function(){pick(b.dataset.pick);});});
      try{var f=localStorage.getItem(key);if(f&&s.querySelector('.pqchip[data-pick="'+f+'"]:not([disabled])'))pick(f);}catch(e){}})();</script>
  </section>`;
}

const tick = (d: string) => `${new Intl.DateTimeFormat("en-US", { weekday: "narrow", timeZone: "UTC" }).format(new Date(`${d}T12:00:00Z`))}`;

function timelineRow(r: TimelineRow, today: string): string {
  const c = r.channel;
  const ahead = c.covered ? `${days(c.covered)} lined up` : "nothing lined up";
  const quiet = !c.first;
  return `<div class="covrow h-${quiet ? "quiet" : c.health}" style="--ch:${channelColour(c.channel)}">
    <a class="covname" href="${chanHref(c.channel)}" title="${esc(`${c.channel}: ${ahead}, one every ${days(c.every)}${c.first ? ` · assign its next script by ${dayName(c.first.recommended)}` : ""}`)}"><i></i><span><b>${esc(short(c.channel))}</b><small>${esc(ahead)}</small></span>${quiet ? `<span class="pqpill h-quiet" title="Nothing to assign: resting (nothing for a month), or no uploads to count from">Quiet</span>` : pill(c.health)}</a>
    <div class="covcells">${r.cells
      .map((cell) => {
        const cls = `cc${cell.state ? ` s-${cell.state}` : ""}${cell.day === today ? " today" : ""}${cell.day.endsWith("-01") ? " m1" : ""}`;
        if (!cell.items.length) return `<span class="${cls}" title="${esc(`${usDate(cell.day)}: nothing`)}"></span>`;
        const title = `${dayName(cell.day)}: ${cell.items.map((i) => `${i.label} (${CELL_LABEL[i.state]})`).join("; ")}`;
        const only = cell.items.length === 1 ? cell.items[0]! : null;
        const href = only?.id ? `/r/${only.id}` : `/day/${cell.day}`;
        return `<a class="${cls}" href="${href}" title="${esc(title)}" aria-label="${esc(title)}"></a>`;
      })
      .join("")}</div>
  </div>`;
}

/** Every channel's days, two weeks back to four ahead, least healthy first, today marked. */
export function coverageTimeline(v: ProductionView | null): string {
  if (!v || !v.timeline.length) return "";
  const first = v.timeline[0]!.cells;
  // A date on each Monday (none near Today, which has its own), so the labels never run into each other.
  const near = (d: string) => Math.abs(daysBetween(d, v.plan.today)) <= 3;
  const head = first
    .map((cell) => {
      const label = cell.day === v.plan.today ? "Today" : tick(cell.day) === "M" && !near(cell.day) ? usDate(cell.day).replace(/\/\d{4}$/, "") : "";
      return `<span class="${cell.day === v.plan.today ? "today" : ""}" title="${esc(dayName(cell.day))}">${label ? `<b>${esc(label)}</b>` : ""}</span>`;
    })
    .join("");
  const legend = CELL_STATES.slice().reverse().map((s) => `<span><i class="cc s-${s}"></i>${esc(CELL_LABEL[s])}</span>`).join("");
  return `<section class="panel cov" id="coverage">
    <h2>Coverage <span class="sub">— how far ahead each channel is, ${esc(usDate(v.from).replace(/\/\d{4}$/, ""))} to ${esc(usDate(v.to).replace(/\/\d{4}$/, ""))}; least healthy first. Tap a day to open it.</span></h2>
    <div class="covlegend">${legend}</div>
    <div class="covscroll" id="covscroll"><div class="covgrid" style="--n:${first.length}">
      <div class="covrow covhead"><span class="covname"></span><div class="covcells">${head}</div></div>
      ${v.timeline.map((r) => timelineRow(r, v.plan.today)).join("")}
    </div></div>
    ${SCRIPT_OPEN}(function(){var s=document.getElementById("covscroll"),t=s&&s.querySelector(".covhead .today"),n=s&&s.querySelector(".covrow:not(.covhead) .covname");if(!s||!t||!n||s.scrollWidth<=s.clientWidth)return;var x=t.getBoundingClientRect().left-s.getBoundingClientRect().left;s.scrollLeft=Math.max(0,x-n.offsetWidth-4*t.offsetWidth);})();</script>
  </section>`;
}

/** /production: the whole queue, the timeline, each channel's lead time, and the margin. */
export function renderProduction(shell: Shell, v: ProductionView | null, msg: string): string {
  const header = pageHeader("Production", `<a class="clear secondary" href="/">← Dashboard</a><a class="clear secondary" href="/my-day?next=1#focus">What should I do next?</a>`);
  if (!v) return layout("Production", shell, `${header}<section class="panel"><div class="empty">The production plan needs the database.</div></section>`);
  const rows = v.plan.channels
    .map((c) => {
      const s = c.first;
      return `<tr class="h-${c.health}"><td class="l"><a class="pqch sm" href="${chanHref(c.channel)}" style="--ch:${channelColour(c.channel)}"><i></i>${esc(c.channel)}</a></td>
        <td>every ${esc(days(c.every))}</td>
        <td>${esc(days(c.lead.total))}${estTag(c.estimates)}<small>${esc(leadParts(c.lead))}</small></td>
        <td>${c.last ? esc(dayName(c.last)) : "<small>—</small>"}<small>${esc(c.covered ? `${days(c.covered)} ahead` : "nothing ahead")}</small></td>
        <td>${s ? `${esc(dayName(s.date))}${s.code ? `<small>${esc(s.code)}</small>` : ""}` : "<small>—</small>"}</td>
        <td>${s ? `${esc(dayName(s.recommended))}<small>latest ${esc(dayName(s.latest))}</small>` : "<small>—</small>"}</td>
        <td>${s ? pill(c.health) : `<span class="pqpill h-quiet">Quiet</span>`}</td></tr>`;
    })
    .join("");
  const how = `<section class="panel pqhow" id="how"><h2>How it's worked out</h2>
    <p>Each channel uploads at its frequency (Settings → Channels). Its next upload with nothing on it comes that many days after its last video lined up; an empty day between two scheduled videos (one pushed back) isn't counted, and neither is a day cleared from Nothing assigned, a paused channel, or one quiet for a month.</p>
    <p>A video has to be assigned early enough to be scripted and voiced: its <b>lead time</b> is the VO buffer (the VO is due that many days before the upload), plus a delegated channel's narrator's turnaround (their profile on Narration), plus the channel's <b>prep</b> days (Settings → Channels). The <b>latest safe</b> day to assign is the upload minus the lead time; the <b>recommended</b> day is the margin before that. The queue goes by the days left to the latest safe day, least first, so two channels uploading the same day are told apart by how long each takes. Videos already assigned with no script, no narrator, or a narrator's VO late join the same queue.</p>
    <p>My Day's <a href="/my-day?next=1#focus">What should I do next?</a> uses the same plan: an assignment past its recommended day is ranked against your VOs by how soon its latest safe day comes.</p>
    <form method="post" action="/production/margin" class="pqmargin"><label>Margin: assign <input type="number" name="margin" value="${v.plan.margin}" min="${MARGIN_BOUNDS.min}" max="${MARGIN_BOUNDS.max}" step="1" inputmode="numeric" required> days before the latest safe day</label><button class="clear secondary">Save</button></form>
  </section>`;
  return layout(
    "Production",
    shell,
    `${header}${msg ? `<div class="rsnote ok"><p>${esc(msg)}</p></div>` : ""}
    ${productionQueue(v, null)}
    ${coverageTimeline(v)}
    <section class="panel"><h2>Channels <span class="sub">— lead time and coverage; prep days are set in <a href="/settings#colours">Settings → Channels</a></span></h2>
      <div class="nt-scroll"><table class="nt-table pqtable"><thead><tr><th class="l">Channel</th><th>Cadence</th><th>Lead time</th><th>Last lined up</th><th>Next empty upload</th><th>Assign by</th><th>Status</th></tr></thead><tbody>${rows}</tbody></table></div>
    </section>
    ${how}`,
  );
}

export interface AssignForm {
  channels: string[];
  channel: string;
  date: string;
  code: string;
  title: string;
  assignee: string;
  scriptUrl: string;
  note: string;
  error: string;
  /** The empty upload it's for, when it came from the queue: its lead time and assign-by days. */
  slot: Slot | null;
}

/** Assign: put the next video on the board, filled in from the queue. */
export function renderAssign(shell: Shell, f: AssignForm): string {
  const s = f.slot;
  const opt = (c: string) => `<option value="${esc(c)}"${c === f.channel ? " selected" : ""}>${esc(c)}</option>`;
  return layout(
    "Assign",
    shell,
    `${pageHeader("Assign a video", `<a class="clear secondary" href="/#queue">← Dashboard</a><a class="clear secondary" href="/production">Production</a>`)}
    ${f.error ? `<div class="rsnote"><p>${esc(f.error)}</p></div>` : ""}
    ${s ? `<section class="pqfeat h-${s.health} pqassignhead" style="--ch:${channelColour(s.channel)}"><div class="pqtop"><span class="pqlbl">From the production queue</span>${pill(s.health)}</div>
      <p class="pqline"><b>${esc(s.channel)}</b> uploads <b>${esc(dayName(s.date))}</b>${s.code ? ` · would be <b>${esc(s.code)}</b>` : ""} · assign by <b>${esc(dayName(s.recommended))}</b>, latest ${esc(dayName(s.latest))}</p></section>` : ""}
    <form method="post" action="/assign" class="panel assignf">
      <div class="assigngrid">
        <label>Channel <select name="channel" required>${f.channels.map(opt).join("")}</select></label>
        <label>Upload day <input type="date" name="date" value="${esc(f.date)}" required></label>
        <label>Video # <input type="text" name="code" value="${esc(f.code)}" maxlength="40" placeholder="VIDEO-046" autocomplete="off"></label>
        <label>Assigned to <input type="text" name="assignee" value="${esc(f.assignee)}" maxlength="80" placeholder="Writer or editor" autocomplete="off"></label>
        <label class="wide">Title <input type="text" name="title" value="${esc(f.title)}" maxlength="200" required placeholder="What If …" autocomplete="off"></label>
        <label class="wide">Script link <input type="url" name="script" value="${esc(f.scriptUrl)}" maxlength="500" placeholder="https://docs.google.com/…"></label>
        <label class="wide">Note <textarea name="note" rows="3" maxlength="1000">${esc(f.note)}</textarea></label>
      </div>
      <p class="hint" style="padding:0">It goes on the board straight away, read the same way as a Discord assignment: its VO is due the VO buffer before the upload. Post it in Discord as usual too; the bot fills this one in rather than adding it twice (same channel, same video # or title).</p>
      <div class="setsave"><button class="clear">Put it on the board</button><a class="clear secondary" href="/#queue">Cancel</a></div>
    </form>`,
  );
}

// ── the title check ────────────────────────────────────────────────────────

/** What the title check found for a title, as the results under the search bar (also sent alone, for checking as you type). */
export function titleResults(q: string, matches: TitleMatch[] | null, checked: number): string {
  if (!q.trim() || !matches) return "";
  const top = matches[0]?.score ?? 0;
  const verdict = !matches.length
    ? `<p class="tcverdict ok"><b>Nothing close</b> in Stories: checked against ${checked.toLocaleString("en-US")} titles.</p>`
    : top >= TOO_CLOSE
      ? `<p class="tcverdict bad"><b>Too close to something already made.</b> ${top === 100 ? "The same title is" : "The same premise is"} below.</p>`
      : top >= CLOSE
        ? `<p class="tcverdict warn"><b>Close to ${matches.filter((m) => m.score >= CLOSE).length === 1 ? "one video" : `${matches.filter((m) => m.score >= CLOSE).length} videos`}.</b> Worth a different angle, or check it's not the same story.</p>`
        : `<p class="tcverdict ok"><b>Nothing too close.</b> A few share a character or some words.</p>`;
  const where = (m: TitleMatch) =>
    m.kind === "upload" ? `uploaded ${m.day ? esc(usDate(m.day)) : ""}` : `on the board${m.day ? ` · airs ${esc(usDate(m.day))}` : ""}`;
  const link = (m: TitleMatch) => {
    const href = m.kind === "upload" ? safeUrl(m.url) : m.id ? `/r/${m.id}` : "";
    return href ? `<a href="${esc(href)}"${m.kind === "upload" ? ' target="_blank" rel="noreferrer"' : ""}>${esc(m.title)}</a>` : esc(m.title);
  };
  return `${verdict}${
    matches.length
      ? `<div class="tclist">${matches
          .map((m) => `<div class="tcrow${m.score >= TOO_CLOSE ? " bad" : m.score >= CLOSE ? " warn" : ""}" style="--ch:${channelColour(m.channel)}">
          <span class="tcpct">${m.score}%</span>
          <span class="tcwhat">${link(m)}<small><i></i>${esc(short(m.channel))} · ${where(m)}</small><small class="tcwhy">${esc(m.reason)}</small></span>
        </div>`)
          .join("")}</div>`
      : ""
  }`;
}

/** The search bar in the production queue: type a title, see what it's close to on every channel. Works without scripts (the form), and checks as you type with them. */
export function titleCheck(q: string, channel: string, results: string): string {
  const opts = [`<option value="">All channels</option>`, ...CHANNELS.filter((c) => c.category === "stories").map((c) => `<option value="${esc(c.name)}"${c.name === channel ? " selected" : ""}>${esc(c.name)}</option>`)].join("");
  return `<div class="tcheck" id="titlecheck">
    <form method="get" action="/#titlecheck" class="tcform" role="search">
      <input type="search" name="tq" value="${esc(q)}" maxlength="200" placeholder="Check a title: What If Doctor Doom Raised Homelander?" aria-label="A title to check against every Stories video" autocomplete="off">
      <select name="tch" aria-label="Which channel to check against">${opts}</select>
      <button class="clear secondary">Check</button>
    </form>
    <div class="tcresults" aria-live="polite">${results}</div>
    ${SCRIPT_OPEN}(function(){var f=document.querySelector("#titlecheck form"),q=f.tq,c=f.tch,out=document.querySelector("#titlecheck .tcresults"),t=0,n=0;
      function run(){var id=++n,v=q.value.trim();if(!v){out.innerHTML="";return;}
        fetch("/titlecheck?q="+encodeURIComponent(v)+"&channel="+encodeURIComponent(c.value),{headers:{accept:"text/html"}}).then(function(r){return r.ok?r.text():"";}).then(function(h){if(id===n)out.innerHTML=h;}).catch(function(){});}
      q.addEventListener("input",function(){clearTimeout(t);t=setTimeout(run,250);});c.addEventListener("change",run);
      f.addEventListener("submit",function(e){e.preventDefault();run();});})();</script>
  </div>`;
}
