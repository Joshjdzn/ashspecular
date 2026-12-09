/**
 * Narration: who records each Stories channel's VOs, the narrators' VOs that
 * need someone or are running late, the videos kept as Ash's on delegated
 * channels, and the one-time set-up. Plus the Narration panel on a video's
 * own page.
 */
import type { Channel } from "../../catalog.js";
import type { StoredRecord } from "../../db/records.js";
import type { Assignment, ChannelNarration, ModeChange, NarrationCounts, Narrator, SetupDone, SetupPreview, VoEvent } from "../../db/narration.js";
import { UNASSIGNED_SOON_DAYS, needsAsh } from "../../db/narration.js";
import {
  COMMENT_MAX, DEFAULT_COMMENT, NARRATOR_STAGES, TURNAROUND_BOUNDS, OWNERSHIP_LABEL, STAGE_LABEL, VO_STATE_LABEL, canStep, channelOwnership, creditComment,
  type NarrationMode, type NarratorStage, type Override, type SetupAction,
} from "../../narration/rules.js";
import { fmtMoney } from "../../finance/money.js";
import { ORG_TZ, VO_BUFFER_DAYS, dateIn, renderIn, shiftDate, usDate } from "../../parse/derive.js";
import { type Shell, channelColour, fmtMin, layout, pageHeader, scriptMark } from "../page.js";
import { esc, safeHref } from "../html.js";
import { channelInk } from "../../catalog.js";

const chip = (name: string) =>
  `<span class="wch" style="--ch:${channelColour(name)}"><i></i>${esc(name.replace(/^Specular (?=.)/, ""))}</span>`;

const md = (d: Date) => usDate(dateIn(ORG_TZ, d)).replace(/\/\d{4}$/, "");

/** "due 12/9" / "2d late" for a VO deadline. */
function dueText(due: Date | null, now: Date): { text: string; late: boolean } {
  if (!due) return { text: "no VO deadline", late: false };
  const h = (due.getTime() - now.getTime()) / 3_600_000;
  if (h < 0) return { text: `${h > -24 ? `${Math.max(1, Math.round(-h))}h` : `${Math.round(-h / 24)}d`} late`, late: true };
  return { text: `VO due ${md(due)}${h < 48 ? ` · ${h < 24 ? `${Math.max(1, Math.round(h))}h` : "tomorrow"}` : ""}`, late: false };
}

/** "4 went to the narrators; 1 you've started stays with you." */
export function modeMessage(name: string, mode: string, r: ModeChange): string {
  const bits = [
    `${name} is ${mode === "delegated" ? "Delegated" : "Personal"} now`,
    r.toNarrators ? `${r.toNarrators} open VO${r.toNarrators === 1 ? "" : "s"} went to the narrators` : "",
    r.toAsh ? `${r.toAsh} open VO${r.toAsh === 1 ? "" : "s"} came back to you` : "",
    r.kept.length ? `${r.kept.length} you've started stay${r.kept.length === 1 ? "s" : ""} yours (${r.kept.map((k) => k.title).join(", ")})` : "",
  ].filter(Boolean);
  return `${bits.join("; ")}.`;
}


// ── the page ───────────────────────────────────────────────────────────────

export interface ChannelLine {
  ch: Channel;
  setting: ChannelNarration | null;
  /** Upload frequency in days, null for none. */
  every: number | null;
  /** Open VOs that are a narrator's on it, and the soonest one's deadline. */
  open: number;
  late: number;
  next: Date | null;
  /** Open VOs on it kept as Ash's though it's delegated. */
  kept: number;
  /** Production paused on the channel: hidden from the list until shown. */
  paused?: boolean;
}

export interface NarrationPageData {
  now: Date;
  channels: ChannelLine[];
  /** Open narrators' VOs (not paused), soonest first. */
  vos: StoredRecord[];
  /** Open VOs kept as Ash's on channels that are delegated (overrides), soonest first. */
  kept: StoredRecord[];
  counts: NarrationCounts;
  setup: SetupDone | null;
  msg: string;
  /** Phase 2: the narrators, everyone on Finance's People list, each VO's assignment, what's submitted, and credit comments to pin. */
  narrators?: Narrator[];
  people?: Array<{ id: number; name: string }>;
  assignments?: Map<number, Assignment>;
  review?: Array<{ record: StoredRecord; a: Assignment }>;
  pins?: Array<{ record: StoredRecord; narrator: string; credit: string }>;
  /** Undo for the schedule a channel's activation respaced. */
  undo?: string;
  /** The pinned comment's wording for every narrated video, and whether it's been changed (else the studio's original). */
  comment?: { text: string; saved: boolean };
}

function setupCard(d: NarrationPageData): string {
  if (!d.setup) {
    return `<section class="panel narr-setup">
      <h2>Set up narration</h2>
      <p>Until it's set up, every VO is yours, exactly as before. The set-up shows you every open Stories VO and where it would go —
        Studios, Anime and FNAF stay yours; Comics, Animation, Manga, Force, Verse, Horror, YOU, Battles, Survives and Piece go to narrators —
        and changes nothing until you confirm.</p>
      <a class="clear" href="/narration/setup">Preview the set-up</a>
    </section>`;
  }
  if (d.setup.dismissed) return "";
  const s = d.setup;
  const bits = [
    `${s.toNarrators} VO${s.toNarrators === 1 ? "" : "s"} went to the narrators`,
    s.kept ? `${s.kept} you'd started stayed yours` : "",
    s.handedOff ? `${s.handedOff} you'd started were handed off` : "",
    s.exception ? `“${s.exception.title}” stays yours` : "",
  ].filter(Boolean);
  return `<section class="panel narr-setup done">
    <h2>Set up on ${esc(usDate(dateIn(ORG_TZ, new Date(s.at))))}</h2>
    <p>${esc(bits.join(" · "))}. No video's deadline, status or tracked time was changed.</p>
    ${s.missing.length ? `<ul class="narr-missing">${s.missing.map((m) => `<li>${esc(m)}</li>`).join("")}</ul>` : ""}
    <div class="narr-acts"><a class="linkbtn" href="/narration/setup">See it again</a>
      <form method="post" action="/narration/setup/dismiss"><button class="linkbtn">Dismiss</button></form></div>
  </section>`;
}

function ownershipForm(line: ChannelLine): string {
  const mode = line.setting?.mode ?? "personal";
  const opt = (v: NarrationMode, label: string) => `<option value="${v}"${mode === v ? " selected" : ""}>${esc(label)}</option>`;
  return `<form method="post" action="/narration/channel" class="narr-modef">
    <input type="hidden" name="channel" value="${esc(line.ch.id)}">
    <select name="mode" aria-label="${esc(line.ch.name)}'s narration" onchange="this.form.requestSubmit()">
      ${opt("personal", "Personal")}${opt("delegated", "Delegated")}
    </select><noscript><button class="linkbtn">Save</button></noscript>
  </form>`;
}

function channelTable(d: NarrationPageData): string {
  const row = (l: ChannelLine) => {
      const own = channelOwnership(l.setting?.mode, l.setting?.primaryId);
      return `<tr>
        <td class="l"><span class="narr-ch" style="--ch:${l.ch.color};--ink:${channelInk(l.ch.color)}"><i></i>${esc(l.ch.name)}</span></td>
        <td class="l">${ownershipForm(l)}${own === "personal" ? "" : `<small class="narr-own ${own}">${esc(OWNERSHIP_LABEL[own])}</small>`}</td>
        <td class="l">${channelNarratorCell(l, d.narrators ?? [])}</td>
        <td>${l.every ? `every ${l.every} day${l.every === 1 ? "" : "s"}` : "<small>no target</small>"}</td>
        <td>${own === "personal" ? "<small>—</small>" : `${l.open}${l.kept ? ` <small>+${l.kept} yours</small>` : ""}`}</td>
        <td>${l.next ? esc(md(l.next)) : "<small>—</small>"}</td>
        <td>${l.late ? `<b class="late">${l.late}</b>` : "<small>0</small>"}</td>
      </tr>`;
  };
  const head = `<thead><tr>
      <th class="l">Channel</th><th class="l">Narration</th><th class="l">Narrator</th><th>Uploads</th><th>Open VOs</th><th>Next VO</th><th>Late</th>
    </tr></thead>`;
  const live = d.channels.filter((l) => !l.paused);
  const paused = d.channels.filter((l) => l.paused);
  return `<section class="panel"><h2>Channels <span class="sub">— the setting is where each new video's VO goes; any one video can go against it from its own page</span></h2>
    <div class="nt-scroll"><table class="nt-table narr-table">${head}<tbody>${live.map(row).join("")}</tbody></table></div>
    ${paused.length ? `<details class="narr-paused"><summary>${paused.length} paused channel${paused.length === 1 ? "" : "s"} hidden: ${esc(paused.map((l) => l.ch.name.replace(/^Specular /, "")).join(", "))}</summary>
      <div class="nt-scroll"><table class="nt-table narr-table">${head}<tbody>${paused.map(row).join("")}</tbody></table></div></details>` : ""}
  </section>`;
}

/** One narrator's VO, or one of Ash's on a delegated channel, as a line with its one-click change. */
function voLine(r: StoredRecord, now: Date, act: { override: Override | "channel"; label: string; title: string }, narrators: Narrator[] = []): string {
  const due = dueText(r.voDue, now);
  const give = act.override === "personal" && narrators.some((n) => n.stage !== "inactive")
    ? `<form method="post" action="/narration/video/${r.id}/assign" class="narr-give"><input type="hidden" name="back" value="/narration"><select name="narrator" aria-label="Give it to">${narratorOptions(narrators, null, "Give to…")}</select><button class="linkbtn">Give</button></form>`
    : "";
  return `<div class="narr-vo${due.late ? " late" : ""}">
    <div class="narr-main"><a class="wt" href="/r/${r.id}#narration">${esc(r.title ?? r.code ?? "(untitled)")}</a>
      <div class="wmeta">${r.channel ? chip(r.channel) : ""}<span class="wwhy${due.late ? " late" : ""}">${esc(due.text)}</span>${
        r.airDate ? `<span>airs ${esc(usDate(r.airDate).replace(/\/\d{4}$/, ""))}</span>` : ""
      }${scriptMark(r)}${r.voNarrator ? `<span>${esc(r.voNarrator)}</span>` : ""}</div></div>
    ${give}<form method="post" action="/narration/video/${r.id}/owner"><input type="hidden" name="owner" value="${act.override}"><input type="hidden" name="back" value="/narration">
      <button class="linkbtn" title="${esc(act.title)}">${esc(act.label)}</button></form>
  </div>`;
}

export function renderNarration(shell: Shell, d: NarrationPageData): string {
  const c = d.counts;
  const delegated = d.channels.filter((l) => l.setting?.mode === "delegated");
  const awaiting = delegated.filter((l) => !l.setting?.primaryId).length;
  const tiles = [
    { n: needsAsh(c), l: "need you" },
    { n: c.unassigned, l: "VOs need a narrator" },
    { n: c.inProgress, l: "with narrators" },
    { n: c.late, l: "late" },
  ]
    .map((t) => `<div class="stat${t.n ? "" : " zero"}"><div class="n">${t.n}</div><div class="l">${esc(t.l)}</div></div>`)
    .join("");
  const summary = `${d.channels.length - delegated.length} personal channel${d.channels.length - delegated.length === 1 ? "" : "s"} · ${delegated.length} delegated${
    awaiting ? `, ${awaiting} still without a narrator` : ""
  } · ${c.review} submitted VO${c.review === 1 ? "" : "s"} awaiting your review`;
  const unassigned = d.vos.filter((r) => !r.voNarrator);
  const needs = `<section class="panel"><h2>Need a narrator <span class="sub">— ${unassigned.length ? `${unassigned.length}, soonest VO first` : "none"}. Late or due within ${UNASSIGNED_SOON_DAYS} days counts as needing you.</span></h2>
    ${
      unassigned.length
        ? `<div class="narr-list">${unassigned.map((r) => voLine(r, d.now, { override: "personal", label: "I'll record it", title: "Make it yours: it goes back in My Day" }, d.narrators ?? [])).join("")}</div>`
        : `<div class="empty">${delegated.length ? "Every delegated VO has a narrator." : "No channel is delegated yet."}</div>`
    }
  </section>`;
  const kept = d.kept.length
    ? `<section class="panel"><h2>Yours on delegated channels <span class="sub">— set to you by hand, so they stay in My Day</span></h2>
        <div class="narr-list">${d.kept.map((r) => voLine(r, d.now, { override: "channel", label: "Give to the narrators", title: "Follow its channel again: it leaves My Day" })).join("")}</div></section>`
    : "";
  return layout(
    "Narration",
    shell,
    `${pageHeader("Narration", `<a class="clear secondary" href="/my-day">My Day</a>`)}
    ${d.msg ? `<div class="mtoast" role="status"><span>${esc(d.msg)}</span><a class="x" href="/narration" aria-label="Dismiss">×</a></div>` : ""}
    ${d.undo ? `<div class="mtoast" role="status"><span>Its upcoming uploads moved to every 4 days.</span><form method="post" action="/moves/undo"><input type="hidden" name="token" value="${esc(d.undo)}"><button class="undo">Undo the schedule</button></form></div>` : ""}
    ${setupCard(d)}
    <div class="stats">${tiles}</div>
    <p class="narr-summary">${esc(summary)}</p>
    ${reviewSection(d.review ?? [], d.now, "/narration#review")}
    ${channelTable(d)}
    ${needs}
    ${inProgressSection(d.vos, d.assignments ?? new Map(), d.now)}
    ${pinsSection(d.pins ?? [], d.comment?.text ?? DEFAULT_COMMENT)}
    ${commentEditor(d.comment ?? { text: DEFAULT_COMMENT, saved: false })}
    ${narratorsSection(d.narrators ?? [], d.people ?? [])}
    ${kept}`,
  );
}

// ── the set-up ─────────────────────────────────────────────────────────────

const ACTION_LABEL: Record<SetupAction, string> = {
  personal: "Stays yours",
  delegate: "To the narrators",
  started: "Started — stays yours",
  exception: "Stays yours",
  decided: "Left as you set it",
};

export function renderSetup(shell: Shell, p: SetupPreview, now: Date, choice: { pieceId: string | null; doomId: number | null }): string {
  const list = (cs: Channel[]) => cs.map((c) => chip(c.name)).join("");
  const handSet = [...p.alreadySet].map(([name, mode]) => `${name} (${mode === "delegated" ? "Delegated" : "Personal"})`);
  const pieceInDelegate = p.delegate.find((c) => p.piece.some((x) => x.id === c.id));
  const pieceQ = pieceInDelegate
    ? ""
    : p.piece.length > 1
      ? `<label class="narr-q">Which channel is Specular Piece? <select name="piece"><option value="">Not one of these — skip it for now</option>${p.piece
          .map((c) => `<option value="${esc(c.id)}"${choice.pieceId === c.id ? " selected" : ""}>${esc(c.name)}${c.formerly?.length ? ` (was ${esc(c.formerly.join(", "))})` : ""}</option>`)
          .join("")}</select></label>`
      : `<p class="narr-warn">Specular Piece isn't on the board under any name, so it's skipped. Add it in Settings → Add a channel (or rename the right one), then set it to Delegated there or on this page.</p>`;
  const doomQ =
    p.doom.length > 1 && !choice.doomId
      ? `<label class="narr-q">Which video is “What If Doctor Doom Fought The Viltrumites?” <select name="doom"><option value="">None of these</option>${p.doom
          .map((r) => `<option value="${r.id}">${esc(r.title ?? "")} · ${esc(r.channel ?? "")}${r.airDate ? ` · airs ${esc(usDate(r.airDate))}` : ""}</option>`)
          .join("")}</select></label>`
      : p.doom.length === 0
        ? `<p class="narr-warn">No open video called “What If Doctor Doom Fought The Viltrumites?” was found. If it's on the board under another title, open it after the set-up and choose “I'll record it” in its Narration panel.</p>`
        : "";
  const counts = new Map<SetupAction, number>();
  for (const r of p.rows) counts.set(r.action, (counts.get(r.action) ?? 0) + 1);
  const rows = p.rows
    .map((row) => {
      const r = p.records.get(row.video.id)!;
      const due = dueText(r.voDue, now);
      const handOff =
        row.action === "started"
          ? `<label class="narr-hand"><input type="checkbox" name="handoff" value="${r.id}"> Hand it off anyway</label>`
          : "";
      return `<tr class="${row.action}${due.late ? " late" : ""}">
        <td class="l"><a href="/r/${r.id}" target="_blank" rel="noreferrer">${esc(row.video.title)}</a>${r.pausedAt ? " <small>paused</small>" : ""}</td>
        <td class="l">${chip(row.video.channel)}</td>
        <td class="${due.late ? "late" : ""}">${esc(due.text)}</td>
        <td>${row.video.tracked >= 1 ? esc(fmtMin(row.video.tracked)) : "<small>—</small>"}</td>
        <td class="l"><b class="narr-act ${row.action}">${esc(ACTION_LABEL[row.action])}</b><small>${esc(row.why)}</small>${handOff}</td>
      </tr>`;
    })
    .join("");
  const done = p.done;
  return layout(
    "Narration set-up",
    shell,
    `${pageHeader("Narration set-up", `<a class="clear secondary" href="/narration">Back to Narration</a>`)}
    <form method="post" action="/narration/setup" class="narr-setupf">
      <section class="panel">
        <h2>${done ? `Set up on ${esc(usDate(dateIn(ORG_TZ, new Date(done.at))))} — running it again only adds what's missing` : "What the set-up does"}</h2>
        <p>Nothing changes until you press <b>Set it up</b>. No video's deadline, status or tracked time is touched: each one just gets a note in its history saying where its VO went.</p>
        <div class="narr-plan">
          <div><h3>Stay yours</h3>${list(p.personal)}</div>
          <div><h3>Go to narrators</h3>${list(p.delegate)}</div>
          <div><h3>Left alone</h3>${chip("Specular Law")}<small>and every other channel</small></div>
        </div>
        ${handSet.length ? `<p class="hint">Already set by hand, so left as they are: ${esc(handSet.join(", "))}.</p>` : ""}
        ${pieceQ}${doomQ}
        ${
          p.dueThisWeek
            ? `<p class="narr-warn"><b>${p.dueThisWeek} VO${p.dueThisWeek === 1 ? "" : "s"} going to the narrators ${p.dueThisWeek === 1 ? "is" : "are"} due within a week</b>, and no narrator is confirmed yet.
                They leave My Day but stay on the Narration page, flagged once they're within ${UNASSIGNED_SOON_DAYS} days. Any you'd rather record yourself, open and choose “I'll record it” — after the set-up, one click on the Narration page.</p>`
            : ""
        }
      </section>
      <section class="panel">
        <h2>Open VOs on the delegated channels <span class="sub">— ${[...counts].map(([a, n]) => `${n} ${ACTION_LABEL[a].toLowerCase()}`).join(" · ") || "none"}</span></h2>
        ${
          rows
            ? `<div class="nt-scroll"><table class="nt-table narr-setup-table"><thead><tr><th class="l">Video</th><th class="l">Channel</th><th>VO</th><th>Tracked</th><th class="l">Goes</th></tr></thead><tbody>${rows}</tbody></table></div>`
            : `<div class="empty">No open VOs on those channels.</div>`
        }
        <div class="setsave">
          ${choice.pieceId ? `<input type="hidden" name="piece" value="${esc(choice.pieceId)}">` : ""}${choice.doomId ? `<input type="hidden" name="doom" value="${choice.doomId}">` : ""}
          ${p.piece.length > 1 || (p.doom.length > 1 && !choice.doomId) ? `<button class="clear secondary" formmethod="get" formaction="/narration/setup">Show it with these answers</button>` : ""}
          <button class="clear">Set it up</button>
        </div>
      </section>
    </form>`,
  );
}

// ── a video's own page ─────────────────────────────────────────────────────

export interface VideoNarration {
  channelMode: NarrationMode;
  override: Override | null;
  events: VoEvent[];
  /** Phase 2: its assignment, the narrators to give it to, and how its narrator is credited. */
  assignment?: Assignment | null;
  narrators?: Narrator[];
  credit?: { name: string; credit: string } | null;
  /** The pinned comment's wording, as edited on the Narration page. */
  comment?: string;
}

const EVENT_TEXT: Record<string, string> = { ash: "you", narrator: "the narrators", channel: "its channel" };

/** The Narration panel on a Stories video's page: whose VO it is, why, and the one control that changes it. */
export function narrationPanel(r: StoredRecord, v: VideoNarration): string {
  if (r.voOwner == null) return "";
  const mine = r.voOwner === "ash";
  const now = new Date();
  const headline = mine
    ? "Your VO — you're recording it, and it's in My Day."
    : r.voNarrator
      ? `${r.voNarrator} has this VO${r.voState ? ` · ${VO_STATE_LABEL[r.voState]}` : ""}.`
      : "A narrator's VO — nobody is on it yet. It isn't in My Day.";
  const why =
    r.status !== "open"
      ? r.status === "done"
        ? "It's done, so it stays as it was recorded."
        : "It was removed."
      : v.override === "personal"
        ? `Set to you by hand${v.channelMode === "delegated" ? ` — ${r.channel} is delegated` : ""}.`
        : v.override === "delegated"
          ? `Given to the narrators by hand${v.channelMode === "personal" ? ` — ${r.channel} is personal` : ""}.`
          : `Follows ${r.channel ?? "its channel"}: ${v.channelMode === "delegated" ? "Delegated" : "Personal"}.`;
  const choice = v.override ?? "channel";
  const opt = (val: Override | "channel", label: string) =>
    `<label class="narr-opt"><input type="radio" name="owner" value="${val}"${choice === val ? " checked" : ""}> ${esc(label)}</label>`;
  const due = r.status === "open" && r.voState !== "submitted" ? dueText(r.voDue, now) : null;
  const history = v.events.length
    ? `<details class="narr-hist"><summary>History · ${v.events.length}</summary><ol>${v.events
        .map(
          (e) =>
            `<li><span>${esc(renderIn(e.at, ORG_TZ, "ET"))}</span> ${esc(e.note || `${EVENT_TEXT[e.from ?? ""] ?? e.from ?? ""} → ${EVENT_TEXT[e.to ?? ""] ?? e.to ?? ""}`)}${e.narrator ? ` · ${esc(e.narrator)}` : ""}</li>`,
        )
        .join("")}</ol></details>`
    : "";
  return `<section class="narr-panel" id="narration">
    <h2>Narration</h2>
    <p class="narr-head ${mine ? "mine" : "theirs"}"><b>${esc(headline)}</b> ${esc(why)}${due && !mine ? ` <span class="${due.late ? "late" : ""}">${esc(due.text)}.</span>` : ""}</p>
    ${
      r.status === "open"
        ? `<form method="post" action="/narration/video/${r.id}/owner" class="narr-ownf">
            ${opt("channel", `Follow ${r.channel ?? "its channel"} (${v.channelMode === "delegated" ? "Delegated" : "Personal"})`)}
            ${opt("personal", "I'll record it")}
            ${opt("delegated", "Give it to a narrator")}
            <input type="hidden" name="back" value="/r/${r.id}#narration">
            <button class="clear secondary">Save</button>
          </form>`
        : ""
    }
    ${workflowBlock(r, v.assignment ?? null, v.narrators ?? [], v.credit ?? null, v.comment)}
    ${history}
  </section>`;
}

/** My Day's one line for narration: only what needs Ash, never the routine. */
export function narrationLine(c: NarrationCounts | null | undefined): string {
  if (!c || !needsAsh(c)) return "";
  const parts = [
    c.review ? `${c.review} submitted VO${c.review === 1 ? "" : "s"} to review` : "",
    c.late ? `${c.late} narrator VO${c.late === 1 ? "" : "s"} late` : "",
    c.unassignedSoon ? `${c.unassignedSoon} due within ${UNASSIGNED_SOON_DAYS} days with no narrator` : "",
  ].filter(Boolean);
  return `<a class="narr-line" href="/narration"><b>Narration needs you</b><span>${esc(parts.join(" · "))}</span><i aria-hidden="true">→</i></a>`;
}

// ── Phase 2: narrators and their VOs ───────────────────────────────────────

const money = (cents: number | null) => (cents === null ? "" : fmtMoney(cents));
export const narratorOptions = (narrators: Narrator[], selected: number | null, none: string) =>
  `<option value="">${esc(none)}</option>${narrators
    .filter((n) => n.stage !== "inactive" || n.id === selected)
    .map((n) => `<option value="${n.id}"${n.id === selected ? " selected" : ""}>${esc(n.name)} · ${esc(STAGE_LABEL[n.stage])}${n.active ? "" : " (inactive)"}</option>`)
    .join("")}`;
const backTo = (back: string) => `<input type="hidden" name="back" value="${esc(back)}">`;

/** One submitted VO to review: listen, then approve (paying the narrator) or send it back. */
export function reviewLine(x: { record: StoredRecord; a: Assignment }, now: Date, back: string): string {
  const r = x.record;
  const link = safeHref(x.a.submissionUrl);
  // Submitted, it waits on Ash: the narrator isn't late, whatever the deadline was.
  const due = { text: r.voDue ? `VO ${r.voDue.getTime() < now.getTime() ? "was " : ""}due ${md(r.voDue)}` : "no VO deadline", late: false };
  return `<div class="narr-vo review">
    <div class="narr-main"><a class="wt" href="/r/${r.id}#narration">${esc(r.title ?? r.code ?? "(untitled)")}</a>
      <div class="wmeta">${r.channel ? chip(r.channel) : ""}<span>${esc(r.voNarrator ?? "")}</span>${
        x.a.submittedAt ? `<span>submitted ${esc(renderIn(x.a.submittedAt, ORG_TZ, "ET"))}</span>` : ""
      }<span class="wwhy${due.late ? " late" : ""}">${esc(due.text)}</span>${x.a.trial ? "<span>paid trial</span>" : ""}</div></div>
    ${link ? `<a class="clear secondary" href="${esc(link)}" target="_blank" rel="noopener noreferrer">Listen</a>` : ""}
    <form method="post" action="/narration/video/${r.id}/approve" class="narr-pay">${backTo(back)}
      <input type="text" name="amount" inputmode="decimal" placeholder="${esc(x.a.compensationCents === null ? "Pay, e.g. 25" : money(x.a.compensationCents))}" aria-label="What it pays" maxlength="12"${x.a.compensationCents === null ? " required" : ""}>
      <button class="clear">Approve</button></form>
    <a class="linkbtn" href="/r/${r.id}#narration">Revisions…</a>
  </div>`;
}

/** Submitted VOs waiting for Ash: on the Narration page and in My Day. */
export function reviewSection(items: Array<{ record: StoredRecord; a: Assignment }>, now: Date, back: string, title = "To review"): string {
  if (!items.length) return "";
  return `<section class="panel narr-review" id="review"><h2>${esc(title)} <span class="sub">— ${items.length} submitted VO${items.length === 1 ? "" : "s"}, oldest first. Approving pays the narrator (one expense) and finishes the video's VO.</span></h2>
    <div class="narr-list">${items.map((x) => reviewLine(x, now, back)).join("")}</div></section>`;
}

/** A narrator's VO along the way: who has it, where it is, and the next step. */
function inProgressLine(r: StoredRecord, a: Assignment | undefined, now: Date): string {
  const due = dueText(r.voDue, now);
  const state = a?.state ?? "unassigned";
  const next =
    state === "assigned"
      ? `<form method="post" action="/narration/video/${r.id}/script">${backTo("/narration#progress")}<input type="hidden" name="on" value="1"><button class="clear secondary" title="The script is final: they can record it">Script approved</button></form>`
      : state === "recording" || state === "revisions"
        ? `<form method="post" action="/narration/video/${r.id}/submit" class="narr-sub">${backTo("/narration#progress")}<input type="url" name="url" placeholder="Their recording's link" aria-label="Link to the recording" maxlength="500"><button class="clear secondary">Submitted</button></form>`
        : "";
  return `<div class="narr-vo${due.late ? " late" : ""}">
    <div class="narr-main"><a class="wt" href="/r/${r.id}#narration">${esc(r.title ?? r.code ?? "(untitled)")}</a>
      <div class="wmeta">${r.channel ? chip(r.channel) : ""}<span>${esc(r.voNarrator ?? "")}</span><span class="narr-state ${state}">${esc(VO_STATE_LABEL[state])}${state === "assigned" ? " · script not approved yet" : ""}</span><span class="wwhy${due.late ? " late" : ""}">${esc(due.text)}</span></div></div>
    ${next}
  </div>`;
}

export function inProgressSection(vos: StoredRecord[], assignments: Map<number, Assignment>, now: Date): string {
  const list = vos.filter((r) => r.voNarrator && r.voState !== "submitted");
  return `<section class="panel" id="progress"><h2>With narrators <span class="sub">— ${list.length ? `${list.length}, soonest VO first` : "none"}. Approve the script once it's final; mark it submitted when their recording comes in.</span></h2>
    ${list.length ? `<div class="narr-list">${list.map((r) => inProgressLine(r, assignments.get(r.id), now)).join("")}</div>` : `<div class="empty">No VO is with a narrator right now.</div>`}</section>`;
}

/** The narrators: who they are, where they are in onboarding, their channels, and adding one. */
/**
 * × beside a narrator's name: take them off the narrators, after a confirm
 * that says what happens to their VOs and channels. A form (POST), so it
 * works without scripts too; the confirm only stops a slip.
 */
function removeNarratorForm(n: Narrator): string {
  const chans = [...n.primaryOf, ...n.backupOf];
  const what = [
    n.open ? `Their ${n.open} open VO${n.open === 1 ? "" : "s"} will need a narrator again.` : "",
    n.primaryOf.length ? `${n.primaryOf.join(", ")} will have no narrator, and stop giving out VOs by itself.` : "",
    n.backupOf.length && !n.primaryOf.length ? `${n.backupOf.join(", ")} will lose ${n.backupOf.length === 1 ? "its" : "their"} backup.` : "",
    "They stay on Finance's People list, and approved VOs and payments stay as they are.",
  ].filter(Boolean).join(" ");
  const msg = `Remove ${n.name} as a narrator?\n\n${what}`;
  return `<form method="post" action="/narration/narrators/${n.id}/remove" class="narr-rm"><button aria-label="${esc(`Remove ${n.name} as a narrator`)}" title="${esc(`Remove ${n.name}${chans.length ? ` (${chans.length} channel${chans.length === 1 ? "" : "s"})` : ""}`)}" onclick="return confirm(${esc(JSON.stringify(msg))})">×</button></form>`;
}

export function narratorsSection(narrators: Narrator[], people: Array<{ id: number; name: string }>): string {
  const taken = new Set(narrators.map((n) => n.id));
  const others = people.filter((p) => !taken.has(p.id));
  const rows = narrators
    .map((n) => `<tr${n.active && n.stage !== "inactive" ? "" : ' class="dim"'}>
      <td class="l"><span class="narr-name"><a href="/narration/narrators/${n.id}">${esc(n.name)}</a>${removeNarratorForm(n)}</span></td>
      <td class="l"><span class="narr-stage ${n.stage}">${esc(STAGE_LABEL[n.stage])}</span>${n.active ? "" : " <small>inactive in Finance</small>"}</td>
      <td class="l">${[...n.primaryOf.map((c) => `${esc(c.replace(/^Specular /, ""))}`), ...n.backupOf.map((c) => `${esc(c.replace(/^Specular /, ""))} <small>backup</small>`)].join(", ") || "<small>—</small>"}</td>
      <td>${n.open}</td><td>${n.approved}</td>
      <td>${n.turnaroundDays !== null ? `${n.turnaroundDays}d` : `<small class="narr-unset" title="Not set: the production plan assumes a turnaround until it is">not set</small>`}</td>
    </tr>`)
    .join("");
  return `<section class="panel" id="narrators"><h2>Narrators <span class="sub">— people on Finance's People list; their pay is set there. Only an Active narrator, active in Finance, is given a channel's VOs by themselves.</span></h2>
    ${rows ? `<div class="nt-scroll"><table class="nt-table narr-table"><thead><tr><th class="l">Narrator</th><th class="l">Stage</th><th class="l">Channels</th><th>Open</th><th>Approved</th><th>Turnaround</th></tr></thead><tbody>${rows}</tbody></table></div>` : `<div class="empty">No narrators yet.</div>`}
    <form method="post" action="/narration/narrators" class="narr-addf">
      ${others.length ? `<select name="person" aria-label="Someone on Finance's People list"><option value="">Someone from Finance's People…</option>${others.map((p) => `<option value="${p.id}">${esc(p.name)}</option>`).join("")}</select><span>or</span>` : ""}
      <input type="text" name="name" placeholder="A new person's name" maxlength="80" aria-label="A new narrator's name">
      <button class="clear secondary">Add narrator</button>
    </form></section>`;
}

/** A channel's narrators and activation, in its row of the channel table. */
export function channelNarratorCell(line: ChannelLine, narrators: Narrator[]): string {
  const s = line.setting;
  if (s?.mode !== "delegated") return "You";
  const primary = narrators.find((n) => n.id === s.primaryId);
  const ready = primary && primary.active && primary.stage === "active";
  return `<form method="post" action="/narration/channel/narrators" class="narr-chf">
      <input type="hidden" name="channel" value="${esc(line.ch.id)}">
      <select name="primary" aria-label="${esc(line.ch.name)}'s narrator">${narratorOptions(narrators, s.primaryId, "No narrator yet")}</select>
      <select name="backup" aria-label="${esc(line.ch.name)}'s backup narrator">${narratorOptions(narrators, s.backupId, "No backup")}</select>
      <button class="linkbtn">Save</button></form>
    ${
      s.activatedAt
        ? `<small class="narr-own assigned">Active since ${esc(usDate(dateIn(ORG_TZ, s.activatedAt)))} — new VOs go to them</small>
           <form method="post" action="/narration/channel/activate" class="narr-inl"><input type="hidden" name="channel" value="${esc(line.ch.id)}"><input type="hidden" name="on" value="0"><button class="linkbtn">Deactivate</button></form>`
        : primary
          ? ready
            ? `<a class="clear narr-inl" href="/narration/channel/${esc(line.ch.id)}/activate">Activate…</a>`
            : `<small class="narr-own unassigned">${esc(primary.name)} isn't confirmed yet (${esc(STAGE_LABEL[primary.stage])}${primary.active ? "" : ", inactive"})</small>`
          : ""
    }`;
}

/** Uploaded narrators' videos whose credit comment still needs posting and pinning. */
export function pinsSection(items: Array<{ record: StoredRecord; narrator: string; credit: string }>, template: string): string {
  if (!items.length) return "";
  return `<section class="panel" id="pins"><h2>Pinned comments <span class="sub">— ${items.length} uploaded video${items.length === 1 ? "" : "s"} to credit: post the comment, pin it, then tick it</span></h2>
    <div class="narr-list">${items
      .map((x) => {
        const text = creditComment(x.narrator, x.credit, template);
        return `<div class="narr-vo">
          <div class="narr-main"><a class="wt" href="/r/${x.record.id}#narration">${esc(x.record.title ?? x.record.code ?? "(untitled)")}</a>
            <div class="wmeta">${x.record.channel ? chip(x.record.channel) : ""}<span>${x.record.airDate ? `aired ${esc(usDate(x.record.airDate).replace(/\/\d{4}$/, ""))}` : ""}</span><span>${esc(x.narrator)}</span></div><pre class="narr-credit">${esc(text)}</pre></div>
          <button class="linkbtn" type="button" onclick="navigator.clipboard&&navigator.clipboard.writeText(${esc(JSON.stringify(text))}).then(()=>{this.textContent='✓ Copied'})">Copy</button>
          <form method="post" action="/narration/video/${x.record.id}/pinned">${backTo("/narration#pins")}<input type="hidden" name="on" value="1"><button class="clear secondary">Posted &amp; pinned</button></form>
        </div>`;
      })
      .join("")}</div></section>`;
}

/** The workflow block in a video's Narration panel: who has it, the next step, the review, the pay, the pinned comment. */
export function workflowBlock(r: StoredRecord, a: Assignment | null, narrators: Narrator[], credit: { name: string; credit: string } | null, template?: string): string {
  if (r.voOwner !== "narrator") return "";
  const state = a?.state ?? "unassigned";
  const back = `/r/${r.id}#narration`;
  const parts: string[] = [];
  if (canStep(state, "assign")) {
    parts.push(`<form method="post" action="/narration/video/${r.id}/assign" class="narr-wf">${backTo(back)}
      <label>Narrator <select name="narrator">${narratorOptions(narrators, a?.narratorId ?? null, a?.narratorId ? "Take it back" : "Pick a narrator")}</select></label>
      <label class="narr-opt"><input type="checkbox" name="trial" value="1"${a?.trial ? " checked" : ""}> Paid trial</label>
      <button class="clear secondary">${a?.narratorId ? "Change" : "Give it to them"}</button></form>`);
  }
  if (a?.narratorId) {
    const pay = a.compensationCents !== null ? `Pays ${money(a.compensationCents)}, fixed when it was given` : "Pay set when it's approved (their pay model can't work it out)";
    parts.push(`<p class="narr-pay-line">${esc(pay)}${a.trial ? " · paid trial" : ""} · <a href="/finance/contractors/${a.narratorId}">their pay in Finance</a></p>`);
  }
  if (state === "assigned") parts.push(`<form method="post" action="/narration/video/${r.id}/script" class="narr-wf">${backTo(back)}<input type="hidden" name="on" value="1"><button class="clear">Script approved for recording</button><small>Having the script isn't the same as it being final: approve it when they can record.</small></form>`);
  if (state === "recording") parts.push(`<form method="post" action="/narration/video/${r.id}/script" class="narr-wf">${backTo(back)}<input type="hidden" name="on" value="0"><small>Script approved ${a?.scriptOkAt ? esc(renderIn(a.scriptOkAt, ORG_TZ, "ET")) : ""}.</small><button class="linkbtn">Take back</button></form>`);
  if (canStep(state, "submit") && a?.narratorId) {
    parts.push(`<form method="post" action="/narration/video/${r.id}/submit" class="narr-wf">${backTo(back)}<input type="url" name="url" placeholder="Link to their recording" maxlength="500" aria-label="Link to the recording"><button class="clear secondary">Mark submitted</button></form>`);
  }
  if (state === "revisions" && a?.revisionNotes) parts.push(`<p class="narr-notes"><b>Revisions asked for:</b> ${esc(a.revisionNotes)}</p>`);
  if (state === "submitted" && a) {
    const link = safeHref(a.submissionUrl);
    parts.push(`<div class="narr-wf col">${link ? `<a class="clear secondary" href="${esc(link)}" target="_blank" rel="noopener noreferrer">Listen to the submission</a>` : "<small>No link was given with the submission.</small>"}
      <form method="post" action="/narration/video/${r.id}/approve" class="narr-pay">${backTo(back)}<input type="text" name="amount" inputmode="decimal" placeholder="${esc(a.compensationCents === null ? "Pay, e.g. 25" : money(a.compensationCents))}" aria-label="What it pays" maxlength="12"${a.compensationCents === null ? " required" : ""}><button class="clear">Approve and pay</button></form>
      <form method="post" action="/narration/video/${r.id}/revisions" class="narr-rev">${backTo(back)}<textarea name="notes" rows="2" placeholder="What to change" maxlength="2000" aria-label="What to change"></textarea><button class="clear secondary">Request revisions</button></form></div>`);
  }
  if (state === "approved" && a) {
    parts.push(`<div class="narr-wf"><span class="narr-state approved">Approved ${a.approvedAt ? esc(renderIn(a.approvedAt, ORG_TZ, "ET")) : ""}${a.compensationCents !== null ? ` · ${money(a.compensationCents)}` : ""}</span>${a.expenseId ? `<a class="linkbtn" href="/finance/expenses/${a.expenseId}">Its expense</a>` : ""}
      <form method="post" action="/narration/video/${r.id}/unapprove" class="narr-inl" onsubmit="return confirm('Take the approval back? The VO is submitted again; its expense is removed if it's still unpaid.')">${backTo(back)}<button class="linkbtn">Undo approval</button></form></div>`);
    if (credit) {
      const text = creditComment(credit.name, credit.credit, template);
      parts.push(`<div class="narr-wf col"><pre class="narr-credit">${esc(text)}</pre><div class="narr-wf"><button class="linkbtn" type="button" onclick="navigator.clipboard&&navigator.clipboard.writeText(${esc(JSON.stringify(text))}).then(()=>{this.textContent='✓ Copied'})">Copy the comment</button>${
        a.commentPinnedAt
          ? `<span class="narr-state approved">Pinned ${esc(renderIn(a.commentPinnedAt, ORG_TZ, "ET"))}</span><form method="post" action="/narration/video/${r.id}/pinned" class="narr-inl">${backTo(back)}<input type="hidden" name="on" value="0"><button class="linkbtn">Not pinned after all</button></form>`
          : `<form method="post" action="/narration/video/${r.id}/pinned" class="narr-inl">${backTo(back)}<input type="hidden" name="on" value="1"><button class="clear secondary">Comment posted &amp; pinned</button></form>`
      }</div></div>`);
    }
  }
  // Credited to the wrong narrator once it's submitted or approved: change who it was. It stays where it is; the pay follows.
  const others = narrators.filter((n) => n.id !== a?.narratorId && n.stage !== "inactive");
  if (a?.narratorId && canStep(state, "reassign") && others.length) {
    const msg = state === "approved"
      ? "Change who narrated this?\n\nIt stays approved. If its payment is still owed, it moves to the new narrator at their pay. If it was already paid, that payment stays as it was and they get a new one to pay."
      : `Change who narrated this?\n\nIt stays ${state === "submitted" ? "submitted, with its file" : "in revisions"}, and pays the new narrator's rate when it's approved.`;
    parts.push(`<details class="narr-wf narr-change" data-keep="nc-${r.id}"><summary>Change narrator</summary>
      <form method="post" action="/narration/video/${r.id}/reassign" class="narr-wf" onsubmit="return confirm(${esc(JSON.stringify(msg))})">${backTo(back)}
        <label>Who narrated it <select name="narrator" required>${narratorOptions(others, null, "Pick a narrator")}</select></label>
        <button class="clear secondary">Change narrator</button>
      </form></details>`);
  }
  return `<div class="narr-flow">${parts.join("")}</div>`;
}

/** A narrator's own page: their profile, pay (in Finance), channels and VOs. */
export function renderNarrator(shell: Shell, n: Narrator, vos: Array<{ record: StoredRecord; a: Assignment }>, msg: string): string {
  const opt = (s: NarratorStage) => `<option value="${s}"${n.stage === s ? " selected" : ""}>${esc(STAGE_LABEL[s])}</option>`;
  const list = vos
    .map(({ record: r, a }) => `<tr><td class="l"><a href="/r/${r.id}#narration">${esc(r.title ?? r.code ?? "(untitled)")}</a></td><td class="l">${r.channel ? chip(r.channel) : ""}</td>
      <td class="l"><span class="narr-state ${a.state}">${esc(VO_STATE_LABEL[a.state])}</span>${a.trial ? " <small>trial</small>" : ""}</td><td>${r.voDue ? esc(md(r.voDue)) : "—"}</td><td>${a.compensationCents !== null ? esc(money(a.compensationCents)) : "<small>—</small>"}</td></tr>`)
    .join("");
  return layout(
    n.name,
    shell,
    `${pageHeader(`🎙️ ${n.name}`, `<a class="clear secondary" href="/narration#narrators">Narration</a><a class="clear secondary" href="/finance/contractors/${n.id}">Pay in Finance</a>`)}
    ${msg ? `<div class="mtoast" role="status"><span>${esc(msg)}</span><a class="x" href="/narration/narrators/${n.id}" aria-label="Dismiss">×</a></div>` : ""}
    <form method="post" action="/narration/narrators/${n.id}" class="panel setgroup settings narr-prof">
      <h2>Profile <span class="sub">— their name, notes, pay and whether they're active are on Finance's People list</span></h2>
      <label>Stage <select name="stage">${NARRATOR_STAGES.map(opt).join("")}</select></label>
      <label>Contact <input type="text" name="contact" value="${esc(n.contact)}" maxlength="200" placeholder="Email, Discord…"></label>
      <label>Credit in the pinned comment <input type="text" name="credit" value="${esc(n.credit)}" maxlength="120" placeholder="${esc(n.name)}"></label>
      <label>Turnaround (days) <input type="number" name="turnaround" value="${n.turnaroundDays ?? ""}" min="${TURNAROUND_BOUNDS.min}" max="${TURNAROUND_BOUNDS.max}" inputmode="numeric" placeholder="Not set"></label>
      <label>Availability <input type="text" name="availability" value="${esc(n.availability)}" maxlength="300" placeholder="e.g. weekdays, 3 VOs a week"></label>
      <div class="setsave"><button class="clear">Save</button></div>
      <p class="hint" style="padding:0">Channels: ${esc([...n.primaryOf, ...n.backupOf.map((c) => `${c} (backup)`)].join(", ") || "none yet — set them on the Narration page")}.${n.active ? "" : " Inactive in Finance: they're given nothing by themselves."}</p>
    </form>
    <section class="panel"><h2>Their VOs <span class="sub">— ${n.open} open · ${n.approved} approved</span></h2>
      ${list ? `<div class="nt-scroll"><table class="nt-table narr-table"><thead><tr><th class="l">Video</th><th class="l">Channel</th><th class="l">Where it is</th><th>VO due</th><th>Pays</th></tr></thead><tbody>${list}</tbody></table></div>` : `<div class="empty">None yet.</div>`}
    </section>`,
  );
}

/** The pinned comment's wording, for every narrated video: one template, edited here. */
export function commentEditor(c: { text: string; saved: boolean }): string {
  return `<form method="post" action="/narration/comment" class="panel narr-commentf" id="comment">
    <h2>Pinned comment <span class="sub">— the explanation every narrated video gets, pinned once it's up. Write <code>{narrator}</code> where their credit goes; without it, "🎙️ Narrated by …" is added at the end.</span></h2>
    <textarea name="text" rows="6" maxlength="${COMMENT_MAX}" aria-label="The pinned comment">${esc(c.text)}</textarea>
    <div class="setsave"><button class="clear">Save the comment</button>${c.saved ? `<button class="clear secondary" name="text" value="" formnovalidate onclick="return confirm('Go back to the studio\\'s original wording?')">Back to the original</button>` : ""}</div>
  </form>`;
}

/**
 * Activating a channel, previewed: who gets its VOs, its new spacing, every
 * upcoming upload that moves (and its VO deadline) and every one that keeps
 * its day because work is committed to it. Nothing changes until it's ticked.
 */
export function renderActivation(shell: Shell, p: {
  ch: Channel; narrator: string; ready: boolean; why: string | null; respaces: boolean; every: number | null; activeAlready: boolean; waiting: number;
  rows: Array<{ record: StoredRecord; to: string | null; kept: string | null }>;
}): string {
  const short = (d: string) => usDate(d).replace(/\/\d{4}$/, "");
  const vo = (air: string) => short(shiftDate(air, -VO_BUFFER_DAYS));
  const moving = p.rows.filter((x) => x.to);
  const rows = p.rows.map((x) => {
    const r = x.record;
    const air = r.airDate!;
    const upload = x.to ? `upload <s>${esc(short(air))}</s> → <b>${esc(short(x.to))}</b>` : `upload ${esc(short(air))}`;
    const voDue = x.to ? `VO due <s>${r.voDue ? esc(md(r.voDue)) : "—"}</s> → <b>${esc(vo(x.to))}</b>` : `VO due ${r.voDue ? esc(md(r.voDue)) : "—"}`;
    const what = x.kept ? `keeps its day — ${esc(x.kept)}` : x.to ? "moves, then goes to the narrator" : "stays, then goes to the narrator";
    return `<div class="narr-vo${x.to ? " moves" : ""}${x.kept ? " kept" : ""}"><div class="narr-main"><a class="wt" href="/r/${r.id}#narration">${esc(r.title ?? r.code ?? "(untitled)")}</a>
      <div class="wmeta"><span>${upload}</span><span>${voDue}</span><span class="narr-what">${what}</span></div></div></div>`;
  }).join("");
  return layout(
    `Activate ${p.ch.name}`,
    shell,
    `${pageHeader(`Activate ${p.ch.name}`, `<a class="clear secondary" href="/narration">← Narration</a>`)}
    <section class="panel">
      <h2>What activating does <span class="sub">— nothing changes until you tick the box and press Activate</span></h2>
      ${p.why ? `<p class="narr-warn">${esc(p.why)}</p>` : ""}
      <ul class="narr-plan-list">
        <li><b>${esc(p.narrator || "Its narrator")}</b> is confirmed for ${esc(p.ch.name)}: its ${p.waiting} VO${p.waiting === 1 ? "" : "s"} waiting for a narrator go to them now, and every new one after, by itself.</li>
        ${p.respaces ? `<li>${esc(p.ch.name)} posts <b>every 4 days</b>${p.every && p.every !== 4 ? ` (now every ${p.every})` : ""}. ${moving.length ? `<b>${moving.length}</b> upcoming upload${moving.length === 1 ? "" : "s"} move to that spacing, each VO and script deadline with it` : "No upcoming upload has to move"}; nothing moves nearer than ${VO_BUFFER_DAYS} days from today.</li>` : ""}
        <li><b>Committed work keeps its day:</b> VOs a narrator already has (or is partway through), yours, and ones done aren't moved; the rest are spaced around them.</li>
        <li>Afterwards, <b>Undo the schedule</b> puts every moved upload back (for 15 minutes). Deactivating later stops new VOs going out; what's given stays.</li>
      </ul>
    </section>
    <section class="panel"><h2>Its upcoming uploads <span class="sub">— ${p.rows.length} · ${moving.length} move</span></h2>
      ${rows ? `<div class="narr-list narr-act-list">${rows}</div>` : `<div class="empty">No upcoming uploads.</div>`}
    </section>
    ${p.ready ? `<form method="post" action="/narration/channel/activate" class="panel rsapply">
      <input type="hidden" name="channel" value="${esc(p.ch.id)}"><input type="hidden" name="on" value="1">
      <label class="rsconfirm"><input type="checkbox" name="confirm" value="1" required> Activate ${esc(p.narrator)} for ${esc(p.ch.name)}${p.respaces ? ", and move its uploads as shown" : ""}.</label>
      <button class="clear">Activate</button>
    </form>` : ""}`,
  );
}
