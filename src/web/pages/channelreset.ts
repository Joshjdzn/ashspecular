/**
 * Channel reset: one channel's upcoming uploads in an order you drag (or
 * move with ↑ ↓), the run they'd go up on, how ready each one is, and the one
 * button that does it — with Undo for a day after.
 */
import { SCRIPT_OPEN } from "../csp.js";
import { esc } from "../html.js";
import { channelColour, layout, pageHeader, type Shell } from "../page.js";
import { ORG_TZ, usDate } from "../../parse/derive.js";
import { VO_STATE_LABEL, type VoState } from "../../narration/rules.js";
import { CHANNEL_RESET_BOUNDS, READY_DAYS, type ResetPlan, type ResetRow } from "../channelreset.js";
import { voFor } from "../moves.js";
import { daysBetween } from "../cadence.js";

export interface ResetExtra { narrator: string | null; voState: VoState | null; owner: "ash" | "narrator" | null }

export interface ChannelResetView {
  today: string;
  lastUp: string | null;
  /** The channel's own frequency. */
  every: number;
  choices: { start: string; every: number; left: Set<number>; rush: boolean };
  plan: ResetPlan;
  extra: Map<number, ResetExtra>;
  undo: { at: Date; text: string } | null;
  done: string;
  undone: boolean;
}

const short = (day: string) => {
  const name = new Intl.DateTimeFormat("en-US", { weekday: "short", timeZone: "UTC" }).format(new Date(`${day}T12:00:00Z`));
  return `${name} ${usDate(day).replace(/\/\d{4}$/, "")}`;
};
const when = (d: Date) => `${new Intl.DateTimeFormat("en-US", { timeZone: ORG_TZ, month: "numeric", day: "numeric", hour: "numeric", minute: "2-digit" }).format(d)} ET`;
const days = (n: number) => `${n} day${n === 1 ? "" : "s"}`;
const voDay = (air: string) => {
  const at = voFor(air);
  return at ? new Intl.DateTimeFormat("en-CA", { timeZone: ORG_TZ }).format(at) : null;
};

/** Where a video is along the way, as a chip. */
function readyChip(r: ResetRow, x: ResetExtra | undefined): string {
  if (r.ready === "cut") return `<span class="crchip ok">✓ VO in · to cut</span>`;
  const who = x?.owner === "narrator" ? (x.narrator ? `${x.narrator}: ${VO_STATE_LABEL[x.voState ?? "assigned"].toLowerCase()}` : "needs a narrator") : "your VO";
  if (r.ready === "script") return `<span class="crchip warn">✎ no script yet</span><span class="crchip">${esc(who)}</span>`;
  return `<span class="crchip">🎙 ${esc(who)}</span>`;
}

function row(r: ResetRow, i: number, v: ChannelResetView): string {
  const x = v.extra.get(r.id);
  const late = r.air && r.air < v.today;
  const vo = r.to && !r.left && r.ready !== "cut" ? voDay(r.to) : null;
  const notes: string[] = [];
  if (r.waited) notes.push(`waits ${days(r.waited)} to be ready in time`);
  if (r.bumped) notes.push(`${days(r.bumped)} later, off a video left where it is`);
  if (vo) notes.push(`VO due <b>${vo < v.today ? "today" : esc(short(vo))}</b>${vo < v.today ? " (tight)" : ""}`);
  const dates = r.left
    ? `<b>${r.air ? esc(short(r.air)) : "not scheduled"}</b> <small>stays</small>`
    : `${r.air ? `<s>${esc(short(r.air))}</s> → ` : `<small>new</small> `}<b>${esc(short(r.to!))}</b>${r.shift ? ` <small>${r.shift > 0 ? "+" : "−"}${Math.abs(r.shift)}d</small>` : ""}`;
  return `<li class="crrow${r.left ? " left" : ""}" draggable="true" data-id="${r.id}">
    <span class="crgrip" aria-hidden="true">⠿</span><span class="crn">${r.left ? "–" : i}</span>
    <div class="crmain"><a href="/r/${r.id}">${esc(r.label)}</a>
      <div class="crchips">${late ? `<span class="crchip late">overdue</span>` : ""}${readyChip(r, x)}</div>
      ${notes.length ? `<small class="crnote">${notes.join(" · ")}</small>` : ""}</div>
    <div class="crdate">${dates}</div>
    <div class="crctl">
      <button type="button" class="crmove" data-dir="-1" aria-label="Move up" title="Move up">↑</button><button type="button" class="crmove" data-dir="1" aria-label="Move down" title="Move down">↓</button>
      <label class="crleave" title="Keep it on its own day, out of the run"><input type="checkbox" class="crleft" value="${r.id}"${r.left ? " checked" : ""}> Leave</label>
    </div>
  </li>`;
}

/** The run on a calendar strip, a week a row: each upload numbered, left-out ones dashed, today ringed. */
function strip(v: ChannelResetView, channel: string): string {
  const p = v.plan;
  const days_ = p.rows.filter((r) => r.to).map((r) => r.to!);
  if (!days_.length) return "";
  const from = [v.today, ...days_].sort()[0]!;
  const to = [...days_].sort().at(-1)!;
  const byDay = new Map<string, string>();
  let n = 0;
  for (const r of p.rows) {
    if (!r.to) continue;
    if (!r.left) n++;
    byDay.set(r.to, `${byDay.get(r.to) ?? ""}<span class="${r.left ? "l" : "u"}" title="${esc(r.label)}">${r.left ? "•" : n}</span>`);
  }
  // Monday-first weeks.
  const dow = (d: string) => (new Date(`${d}T12:00:00Z`).getUTCDay() + 6) % 7;
  const cells: string[] = [];
  const first = new Date(`${from}T12:00:00Z`);
  first.setUTCDate(first.getUTCDate() - dow(from));
  const total = Math.min(371, daysBetween(first.toISOString().slice(0, 10), to) + 1);
  for (let i = 0; i < total; i++) {
    const d = new Date(first.getTime() + i * 86_400_000).toISOString().slice(0, 10);
    const cls = [d === v.today ? "today" : "", d < v.today ? "past" : "", byDay.has(d) ? "has" : ""].filter(Boolean).join(" ");
    cells.push(`<div class="${cls}"><small>${Number(d.slice(8))}</small>${byDay.get(d) ?? ""}</div>`);
  }
  return `<div class="crstrip" style="--ch:${channelColour(channel)}" aria-label="The run on a calendar"><div class="crdow"><span>Mon</span><span>Tue</span><span>Wed</span><span>Thu</span><span>Fri</span><span>Sat</span><span>Sun</span></div><div class="crgrid">${cells.join("")}</div></div>`;
}

export function renderChannelReset(shell: Shell, channel: string, v: ChannelResetView | null): string {
  const base = `/channel/${encodeURIComponent(channel)}/reset`;
  const header = pageHeader(`Reset ${channel}`, `<a class="clear secondary" href="/channel/${encodeURIComponent(channel)}">← ${esc(channel)}</a><a class="clear secondary" href="/calendar?mode=posting">Calendar</a>`);
  if (!v) return layout("Channel reset", shell, `${header}<section class="panel"><div class="empty">There's no channel called ${esc(channel)}.</div></section>`);
  const p = v.plan;
  const undoForm = (label: string) =>
    `<form method="post" action="${base}/undo" class="rsinline"><button class="clear secondary" data-confirm="Put ${esc(channel)}'s uploads and their deadlines back as they were before the reset?">${esc(label)}</button></form>`;
  const notes = [
    v.done ? `<div class="rsnote ok"><p><b>Done.</b> ${esc(v.done)}</p>${undoForm("Undo")}<a class="clear secondary" href="/calendar?mode=posting">Open the calendar</a></div>` : "",
    v.undone ? `<div class="rsnote"><p>Undone: ${esc(channel)}'s uploads and their deadlines are back as they were.</p></div>` : "",
    !v.done && v.undo ? `<div class="rsnote"><p>Last reset ${esc(when(v.undo.at))}: ${esc(v.undo.text)}</p>${undoForm("Undo it")}</div>` : "",
  ].join("");

  const inRun = p.rows.filter((r) => !r.left).length;
  const ready = { cut: 0, vo: 0, script: 0 };
  for (const r of p.rows) if (!r.left) ready[r.ready]++;
  const gapNote = p.gap !== null && p.gap > v.choices.every
    ? `<span class="crwarn">${days(p.gap)} since its last upload (${esc(short(v.lastUp!))}): more than every ${v.choices.every}</span>`
    : v.lastUp ? `<span>last up ${esc(short(v.lastUp))}</span>` : `<span>nothing up yet</span>`;
  const summary = `<div class="crsum" style="--ch:${channelColour(channel)}">
    <div><b>${inRun}</b><small>in the run</small></div>
    <div><b>${p.first ? esc(short(p.first)) : "—"}</b><small>first</small></div>
    <div><b>${p.last ? esc(short(p.last)) : "—"}</b><small>last</small></div>
    <div><b>${p.moved}</b><small>move</small></div>
    <p>${gapNote} · ${ready.cut} with the VO in, ${ready.vo} waiting on a VO, ${ready.script} with no script yet</p>
  </div>`;

  const { min, max } = CHANNEL_RESET_BOUNDS.every;
  const form = `<form method="get" action="${base}" id="crform" class="crwrap">
    <input type="hidden" name="order" value="${esc(p.rows.map((r) => r.id).join(","))}">
    <input type="hidden" name="left" value="${esc([...v.choices.left].join(","))}">
    <section class="panel crset">
      <p class="hint" style="padding:0">Put ${esc(channel)}'s upcoming videos (overdue ones too) back on a clean run, in the order you want. Drag a video, or use ↑ ↓; the dates update as you go. Nothing changes until you press <b>Reset</b> at the bottom, and Undo puts it all back for a day after.</p>
      <div class="crfields">
        <label>First upload <input type="date" name="start" value="${esc(v.choices.start)}" min="${esc(v.today)}"></label>
        <label>Every <input type="number" name="every" value="${v.choices.every}" min="${min}" max="${max}" inputmode="numeric"> days${v.choices.every !== v.every ? ` <small>(its frequency is ${v.every})</small>` : ""}</label>
        <label class="crcheck"><input type="checkbox" name="rush" value="1"${v.choices.rush ? " checked" : ""}> Rush: don't wait for videos to be ready</label>
      </div>
      <p class="hint crrule" style="padding:0">${v.choices.rush
        ? "Rush is on: every video takes its turn, ready or not."
        : `Each video waits until it can be ready: ${READY_DAYS.cut} days out with its VO in (to cut it), ${READY_DAYS.vo} waiting on its VO, ${READY_DAYS.script} with no script yet. Put ready ones first to fill the soonest days.`}</p>
      <div class="crsorts"><span>Order:</span><button class="clear secondary" name="sort" value="ready" title="VO in first, then waiting on a VO, then no script; each in its current order">Ready first</button><button class="clear secondary" name="sort" value="current" title="Back to the order they're in now">As they are now</button><noscript><button class="clear">Show</button></noscript></div>
    </section>
    <section class="panel"><h2>The run <span class="sub">— numbered in the order they go up</span></h2>${summary}${strip(v, channel)}</section>
    <section class="panel"><h2>The order <span class="sub">— drag, or ↑ ↓ · Leave keeps a video on its own day</span></h2>
      ${p.rows.length ? `<ol class="crlist" id="crlist">${(() => { let n = 0; return p.rows.map((r) => row(r, r.left ? 0 : ++n, v)).join(""); })()}</ol>` : `<div class="empty">${esc(channel)} has nothing coming up to reset.</div>`}
    </section>
  </form>`;

  const apply = p.moved
    ? `<form method="post" action="${base}" class="panel rsapply">
        <input type="hidden" name="start" value="${esc(v.choices.start)}"><input type="hidden" name="every" value="${v.choices.every}">
        <input type="hidden" name="order" value="${esc(p.rows.map((r) => r.id).join(","))}"><input type="hidden" name="left" value="${esc([...v.choices.left].join(","))}">
        ${v.choices.rush ? `<input type="hidden" name="rush" value="1">` : ""}
        <p>${p.moved} upload${p.moved === 1 ? "" : "s"} on ${esc(channel)} move to this run, each with its VO and script deadlines. A VO that would be due before today is due today.</p>
        <label class="rsconfirm"><input type="checkbox" name="confirm" value="1" required> I understand this moves ${esc(channel)}'s uploads and deadlines.</label>
        <button class="clear">Reset ${esc(channel)}</button>
      </form>`
    : p.rows.length ? `<section class="panel"><div class="empty">Already on this run: nothing would move.</div></section>` : "";

  // Drag (or ↑ ↓) and Leave rewrite the hidden fields and fetch the new preview in place; without scripts, Show does it.
  const script = `${SCRIPT_OPEN}
  (function () {
    var form = document.getElementById("crform");
    if (!form) return;
    function sync() {
      var rows = form.querySelectorAll(".crrow");
      form.elements.order.value = Array.prototype.map.call(rows, function (r) { return r.getAttribute("data-id"); }).join(",");
      form.elements.left.value = Array.prototype.filter.call(form.querySelectorAll(".crleft"), function (c) { return c.checked; }).map(function (c) { return c.value; }).join(",");
    }
    var timer = null;
    function refresh(extra) {
      sync();
      clearTimeout(timer);
      timer = setTimeout(function () {
        var params = new URLSearchParams(new FormData(form));
        if (extra) params.set(extra[0], extra[1]);
        var url = form.action + "?" + params.toString();
        if (!window.fetch || !window.DOMParser) { location.href = url; return; }
        document.body.classList.add("crbusy");
        fetch(url, { headers: { Accept: "text/html" } }).then(function (r) { return r.text(); }).then(function (html) {
          var doc = new DOMParser().parseFromString(html, "text/html");
          var main = document.querySelector("main"), next = doc.querySelector("main");
          if (!main || !next) { location.href = url; return; }
          var y = window.scrollY;
          main.innerHTML = next.innerHTML;
          window.scrollTo(0, y);
          history.replaceState(null, "", url);
          document.body.classList.remove("crbusy");
          init();
        }).catch(function () { location.href = url; });
      }, 250);
    }
    function init() {
      form = document.getElementById("crform");
      if (!form) return;
      var list = document.getElementById("crlist"), dragging = null;
      form.addEventListener("submit", function (e) {
        var b = e.submitter;
        e.preventDefault();
        refresh(b && b.name === "sort" ? ["sort", b.value] : null);
      });
      form.addEventListener("change", function (e) { if (e.target.matches("input")) refresh(); });
      if (!list) return;
      list.addEventListener("click", function (e) {
        var b = e.target.closest(".crmove");
        if (!b) return;
        var li = b.closest(".crrow"), dir = Number(b.getAttribute("data-dir"));
        var to = dir < 0 ? li.previousElementSibling : li.nextElementSibling;
        if (!to) return;
        if (dir < 0) list.insertBefore(li, to); else list.insertBefore(to, li);
        refresh();
      });
      list.addEventListener("dragstart", function (e) { dragging = e.target.closest(".crrow"); if (dragging) { dragging.classList.add("dragging"); e.dataTransfer.effectAllowed = "move"; } });
      list.addEventListener("dragend", function () { if (dragging) dragging.classList.remove("dragging"); dragging = null; refresh(); });
      list.addEventListener("dragover", function (e) {
        if (!dragging) return;
        e.preventDefault();
        var over = e.target.closest(".crrow");
        if (!over || over === dragging) return;
        var box = over.getBoundingClientRect();
        list.insertBefore(dragging, e.clientY > box.top + box.height / 2 ? over.nextElementSibling : over);
      });
    }
    init();
  })();
  </script>`;

  return layout(`Reset ${channel}`, shell, `${header}${notes}${form}${apply}${script}`);
}
