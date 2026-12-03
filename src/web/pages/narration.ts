/**
 * Narration: who records each Stories channel's VOs, the narrators' VOs that
 * need someone or are running late, the videos kept as Ash's on delegated
 * channels, and the one-time set-up. Plus the Narration panel on a video's
 * own page.
 */
import type { Channel } from "../../catalog.js";
import type { StoredRecord } from "../../db/records.js";
import type { ChannelNarration, ModeChange, NarrationCounts, SetupDone, SetupPreview, VoEvent } from "../../db/narration.js";
import { UNASSIGNED_SOON_DAYS, needsAsh } from "../../db/narration.js";
import { OWNERSHIP_LABEL, VO_STATE_LABEL, channelOwnership, type NarrationMode, type Override, type SetupAction } from "../../narration/rules.js";
import { ORG_TZ, dateIn, renderIn, usDate } from "../../parse/derive.js";
import { type Shell, channelColour, fmtMin, layout, pageHeader, scriptMark } from "../page.js";
import { esc } from "../html.js";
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
  const rows = d.channels
    .map((l) => {
      const own = channelOwnership(l.setting?.mode, l.setting?.primaryId);
      return `<tr>
        <td class="l"><span class="narr-ch" style="--ch:${l.ch.color};--ink:${channelInk(l.ch.color)}"><i></i>${esc(l.ch.name)}</span></td>
        <td class="l">${ownershipForm(l)}${own === "personal" ? "" : `<small class="narr-own ${own}">${esc(OWNERSHIP_LABEL[own])}</small>`}</td>
        <td class="l">${own === "personal" ? "You" : "<small>none yet</small>"}</td>
        <td>${l.every ? `every ${l.every} day${l.every === 1 ? "" : "s"}` : "<small>no target</small>"}</td>
        <td>${own === "personal" ? "<small>—</small>" : `${l.open}${l.kept ? ` <small>+${l.kept} yours</small>` : ""}`}</td>
        <td>${l.next ? esc(md(l.next)) : "<small>—</small>"}</td>
        <td>${l.late ? `<b class="late">${l.late}</b>` : "<small>0</small>"}</td>
      </tr>`;
    })
    .join("");
  return `<section class="panel"><h2>Channels <span class="sub">— the setting is where each new video's VO goes; any one video can go against it from its own page</span></h2>
    <div class="nt-scroll"><table class="nt-table narr-table"><thead><tr>
      <th class="l">Channel</th><th class="l">Narration</th><th class="l">Narrator</th><th>Uploads</th><th>Open VOs</th><th>Next VO</th><th>Late</th>
    </tr></thead><tbody>${rows}</tbody></table></div>
  </section>`;
}

/** One narrator's VO, or one of Ash's on a delegated channel, as a line with its one-click change. */
function voLine(r: StoredRecord, now: Date, act: { override: Override | "channel"; label: string; title: string }): string {
  const due = dueText(r.voDue, now);
  return `<div class="narr-vo${due.late ? " late" : ""}">
    <div class="narr-main"><a class="wt" href="/r/${r.id}#narration">${esc(r.title ?? r.code ?? "(untitled)")}</a>
      <div class="wmeta">${r.channel ? chip(r.channel) : ""}<span class="wwhy${due.late ? " late" : ""}">${esc(due.text)}</span>${
        r.airDate ? `<span>airs ${esc(usDate(r.airDate).replace(/\/\d{4}$/, ""))}</span>` : ""
      }${scriptMark(r)}${r.voNarrator ? `<span>${esc(r.voNarrator)}</span>` : ""}</div></div>
    <form method="post" action="/narration/video/${r.id}/owner"><input type="hidden" name="owner" value="${act.override}"><input type="hidden" name="back" value="/narration">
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
        ? `<div class="narr-list">${unassigned.map((r) => voLine(r, d.now, { override: "personal", label: "I'll record it", title: "Make it yours: it goes back in My Day" })).join("")}</div>`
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
    ${setupCard(d)}
    <div class="stats">${tiles}</div>
    <p class="narr-summary">${esc(summary)}</p>
    ${channelTable(d)}
    ${needs}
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
  const due = r.status === "open" ? dueText(r.voDue, now) : null;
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
