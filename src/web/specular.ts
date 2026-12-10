/**
 * Specular compilations in Story Lab: the next Movie and the next Sleep,
 * each with ↻ Reroll and Use; a page per compilation with its output block
 * and editor package; and the catalog — history, exclusions, runtimes.
 */
import type { FastifyInstance } from "fastify";
import {
  compilationChannel, addExclusion, addSkip, discardCompilation, listCompilations, listExclusions, loadCatalog, loadPast, planCompilation,
  listSkips, removeExclusion, renameCompilation, savePackage, setRuntime, setSources, sourceTexts, syncPosted, takenDays, todayOrg, voiceSamples,
  addUsedThumbs, listUsedThumbs, removeUsedThumb, setThumb, shiftCompilations, type Compilation, type UsedThumb,
} from "../db/compilations.js";
import { moviePicks, nextMovieSlot, nextSleepSlot, retitle, sleepPicks, thumbPick, typicalRuntime, type Kind, type Pick, type Source } from "../compilations/engine.js";
import { canWritePackages, writePackage } from "../compilations/package.js";
import { shiftDate, usDate } from "../parse/derive.js";
import { channelColour, layout, pageHeader, type Shell } from "./page.js";
import { channelInk } from "../catalog.js";
import { esc } from "./html.js";
import { safeDate } from "./http.js";
import { compactViews } from "./performance.js";

const LABEL: Record<Kind, string> = { movie: "MOVIE", sleep: "SLEEP" };
const ICON: Record<Kind, string> = { movie: "🎬", sleep: "🌙" };
const SLEEP_NOTES =
  "Keep stories back to back, remove outros/end screens where needed, normalize audio, and make the result feel like one uninterrupted listening compilation.";

const scoreColour = (n: number) => (n >= 70 ? "#3CCB84" : n >= 55 ? "#9BD35A" : n >= 40 ? "#E8C547" : "#E5534B");
/** 1:36:20, or 24:10 under an hour. */
export function clock(secs: number): string {
  const s = Math.round(secs);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}
const shortChannel = (c: string) => c.replace(/^Specular /, "");
const num3 = (n: number | null) => (n === null ? "###" : String(n).padStart(3, "0"));
/** 2026-11-30 → 11-30-2026: how a compilation's day is written in its line. */
const dashDate = (d: string) => `${d.slice(5, 7)}-${d.slice(8, 10)}-${d.slice(0, 4)}`;
/** "MOVIE-033". */
const compCode = (c: { kind: Kind; number: number | null }) => `${LABEL[c.kind]}-${num3(c.number)}`;
/** Its title as posted: a Movie's ends "(Full Movie)". */
const compTitle = (c: { kind: Kind; title: string }) => (c.kind === "movie" && !/\(full movie\)\s*$/i.test(c.title) ? `${c.title} (Full Movie)` : c.title);
/** A compilation in one line: "11-30-2026 | MOVIE-033 | Could Spider-Man Survive …? (Full Movie)". */
export const compilationLine = (c: { kind: Kind; number: number | null; title: string; slotDate: string | null }) => `${c.slotDate ? dashDate(c.slotDate) : "—"} | ${compCode(c)} | ${compTitle(c)}`;
/** The line's parts, for a list: date · code · title. */
const lineParts = (c: Compilation) =>
  `<span class="spd">${c.slotDate ? esc(dashDate(c.slotDate)) : "—"}</span><span class="spsep">|</span><span class="spk ${c.kind}">${esc(compCode(c))}</span><span class="spsep">|</span><span class="spt">${esc(compTitle(c))}</span>`;

// ── state ──────────────────────────────────────────────────────────────────

interface KindState {
  kind: Kind;
  pick: Pick | null;
  /** How many other picks are waiting behind this one. */
  more: number;
  slot: string;
  upcoming: Compilation[];
  /** Today (ET): the earliest day one can be set for. */
  today: string;
}
export interface SpecularState {
  movie: KindState;
  sleep: KindState;
  typical: number;
  catalog: number;
  excluded: number;
  unknown: number;
  /** Planned in the last two weeks for a day that has passed, and not posted: a day missed. */
  missed: Compilation[];
  today: string;
}

async function picksFor(kind: Kind, catalog: Source[]): Promise<{ picks: Pick[]; slot: string }> {
  const today = todayOrg();
  const [past, skips, days, used] = await Promise.all([loadPast(), listSkips(kind), takenDays(kind), listUsedThumbs()]);
  // The thumbnail it'll reuse leads the title: the same pick as the one claimed when it's used.
  const picks = kind === "movie" ? moviePicks(catalog, past, { today, skipped: skips, limit: 30, usedThumbs: new Set(used.map((t) => t.videoId)) }) : sleepPicks(catalog, past, { today, skipped: skips, limit: 30 });
  const slot = kind === "movie" ? nextMovieSlot(today, days.taken, days.daysOff) : nextSleepSlot(today, days.last, days.taken);
  return { picks, slot };
}

export async function specularState(): Promise<SpecularState> {
  const { sources, excluded } = await loadCatalog();
  await syncPosted(sources);
  const today = todayOrg();
  const all = await listCompilations({ statuses: ["planned"], limit: 80 });
  const planned = all.filter((c) => (c.slotDate ?? "") >= today);
  const missed = all.filter((c) => c.slotDate && c.slotDate < today && c.slotDate >= shiftDate(today, -14)).reverse();
  const one = async (kind: Kind): Promise<KindState> => {
    const { picks, slot } = await picksFor(kind, sources);
    return { kind, pick: picks[0] ?? null, more: Math.max(0, picks.length - 1), slot, upcoming: planned.filter((c) => c.kind === kind).reverse(), today };
  };
  const [movie, sleep] = [await one("movie"), await one("sleep")];
  return { movie, sleep, typical: typicalRuntime(sources), catalog: sources.length, excluded: excluded.length, unknown: sources.filter((s) => s.runtime === null).length, missed, today };
}

// ── editor packages, written in the background ─────────────────────────────

const writing = new Set<number>();
const failed = new Map<number, string>();

/** The sources of a compilation with no script to read yet. */
export async function missingTexts(c: Compilation): Promise<Compilation["sources"]> {
  const texts = await sourceTexts(c.sources.map((s) => s.id));
  return c.sources.filter((s) => !texts.has(s.id));
}

export function startPackage(id: number): void {
  if (writing.has(id)) return;
  writing.add(id);
  failed.delete(id);
  void (async () => {
    const [c] = await listCompilations({ id });
    if (!c || c.kind !== "movie") return;
    const texts = await sourceTexts(c.sources.map((s) => s.id));
    const missing = c.sources.filter((s) => !texts.has(s.id));
    if (missing.length) throw new Error(`No script yet for: ${missing.map((s) => s.title).join("; ")}`);
    const pkg = await writePackage(c.title, c.sources.map((s) => ({ id: s.id, title: s.title, text: texts.get(s.id)! })), voiceSamples());
    await savePackage(id, {
      order: pkg.order, intro: pkg.intro, transitions: pkg.transitions,
      note: JSON.stringify({ fits: pkg.titleFits, note: pkg.titleNote, better: pkg.betterTitle }),
    });
  })()
    .catch((err) => {
      console.error(`[specular] package for #${id} failed:`, err);
      failed.set(id, err instanceof Error ? err.message : String(err));
    })
    .finally(() => writing.delete(id));
}

// ── Story Lab panel ────────────────────────────────────────────────────────

function sourceRow(s: { title: string; channel: string; runtime: number | null; runtimeFrom?: string | null }, typical: number, i: number): string {
  const rt = s.runtime !== null ? clock(s.runtime) : `~${Math.round(typical / 60)}m`;
  const est = s.runtime === null ? ` <em title="Runtime not known yet — the catalog's typical length is used">est.</em>` : s.runtimeFrom && s.runtimeFrom !== "youtube" && s.runtimeFrom !== "manual" ? ` <em title="From its ${esc(s.runtimeFrom)}">≈</em>` : "";
  return `<li><span class="spn">${i + 1}</span><span class="spt">${esc(s.title)}</span><span class="spch" style="--chink:${channelInk(channelColour(s.channel))}">${esc(shortChannel(s.channel))}</span><span class="sprt">${rt}${est}</span></li>`;
}

function pickCard(k: KindState, typical: number): string {
  const head = `<header><span class="spkind">${ICON[k.kind]} ${k.kind === "movie" ? "Movie" : "Sleep"}</span><span class="spslot">next slot · ${esc(usDate(k.slot))}</span></header>`;
  if (!k.pick) {
    return `<article class="spcard" id="sp-${k.kind}" style="--ch:${channelColour(compilationChannel(k.kind))}">${head}
      <p class="hint">Nothing left that fits without repeating an earlier ${k.kind === "movie" ? "Movie" : "Sleep"} — rerolled picks come back after three weeks.</p></article>`;
  }
  const p = k.pick;
  const hidden = `<input type="hidden" name="kind" value="${k.kind}"><input type="hidden" name="combo" value="${esc(p.combo)}">`;
  return `<article class="spcard" id="sp-${k.kind}" style="--ch:${channelColour(compilationChannel(k.kind))}">${head}
    <div class="sptitle"><h3>${esc(p.title)}</h3><span class="wnscore" style="--sc:${scoreColour(p.score)}">${p.score}<small>/100</small></span></div>
    <ol class="splist">${p.sources.map((s, i) => sourceRow(s, typical, i)).join("")}</ol>
    <p class="sptotal">Total source runtime <b>${clock(p.runtime)}</b> · ${p.sources.length} videos${p.estimated ? ` · ${p.estimated} estimated` : ""}${
      p.overlap ? ` · shares ${p.overlap} with an earlier ${k.kind === "movie" ? "Movie" : "Sleep"}` : ""
    }</p>
    ${p.why.length ? `<p class="spwhy">${p.why.map(esc).join(" · ")}</p>` : ""}
    <div class="wnacts">
      <form method="post" action="/story-lab/specular/reroll" data-swap>${hidden}<button class="wnbtn" title="A different combination — this one won't come back for three weeks">↻ Reroll</button></form>
      <form method="post" action="/story-lab/specular/use" class="spuse">${hidden}
        <label class="spdate" title="The day it goes up: the next free slot, or any day from today without a ${k.kind === "movie" ? "Movie" : "Sleep"} on it">For <input type="date" name="slot" value="${esc(k.slot)}" min="${esc(k.today)}" required></label>
        <button class="wnbtn go" title="Put it on the calendar on the day picked${k.kind === "movie" ? " and write the intro and transitions" : ""}">✓ Use</button></form>
      ${k.more ? `<span class="wnskip">${k.more} more combinations behind it</span>` : ""}
    </div>
  </article>`;
}

/** One click to move every planned compilation from a day on, a day later or earlier — for a day missed. */
function shiftForm(s: SpecularState): string {
  const from = s.missed[0]?.slotDate ?? s.today;
  return `<form method="post" action="/story-lab/specular/shift" class="spshift">
    <span class="spshl">Move every planned</span>
    <select name="kind" aria-label="Which compilations"><option value="all">Movie &amp; Sleep</option><option value="movie">Movie</option><option value="sleep">Sleep</option></select>
    <label>from <input type="date" name="from" value="${esc(from)}" required></label>
    <span class="spshb"><button class="wnbtn" name="days" value="-1" title="Everything planned from that day on, a day earlier">← A day earlier</button><button class="wnbtn go" name="days" value="1" title="Everything planned from that day on, a day later — for a day missed">A day later →</button></span>
  </form>`;
}

export function specularPanel(s: SpecularState, msg = ""): string {
  const upcoming = [...s.missed, ...s.movie.upcoming, ...s.sleep.upcoming].sort((a, b) => (a.slotDate ?? "").localeCompare(b.slotDate ?? ""));
  return `<div class="panel ideas spanel" id="specular"><h2>Specular compilations <span class="sub">— a Movie every day, a Sleep every 4 days, from all ${s.catalog.toLocaleString("en-US")} long-form Stories videos${
    s.excluded ? ` (${s.excluded} excluded)` : ""
  } · <a href="/story-lab/specular">history, exclusions &amp; runtimes</a></span></h2>
    ${s.unknown ? `<p class="hint sphint">${s.unknown} videos have no runtime yet — they count as ~${Math.round(s.typical / 60)} minutes until YouTube's (read with the YouTube API key) or their script's length fills it in — or set one by hand.</p>` : ""}
    <div class="spgrid">${pickCard(s.movie, s.typical)}${pickCard(s.sleep, s.typical)}</div>
    ${
      upcoming.length
        ? `<div class="spnext"><h4>Planned</h4>${msg ? `<div class="ualinked" role="status">${esc(msg)}</div>` : ""}${shiftForm(s)}<ul>${upcoming
            .map((c) => `<li><a href="/story-lab/specular/${c.id}">${lineParts(c)}${
              (c.slotDate ?? "") < s.today ? `<span class="spmissed">missed · not posted</span>` : ""}${
              c.kind === "movie" ? (c.packagedAt ? `<span class="spok">✓ package</span>` : writing.has(c.id) ? `<span class="spwait">writing…</span>` : `<span class="spwait">no package</span>`) : ""
            }</a></li>`)
            .join("")}</ul></div>`
        : ""
    }
    <script>
    (function () {
      var panel = document.getElementById("specular");
      panel.addEventListener("submit", function (e) {
        var form = e.target;
        if (!form.hasAttribute("data-swap") || !window.fetch || !window.DOMParser) return;
        e.preventDefault();
        var card = form.closest(".spcard");
        card.classList.add("busy");
        fetch(form.action, { method: "POST", body: new URLSearchParams(new FormData(form)), headers: { Accept: "text/html" } })
          .then(function (r) { return r.text(); })
          .then(function (html) {
            var next = new DOMParser().parseFromString(html, "text/html").getElementById(card.id);
            if (next) card.replaceWith(document.importNode(next, true)); else location.reload();
          })
          .catch(function () { form.submit(); });
      });
    })();
    </script>
  </div>`;
}

// ── one compilation ────────────────────────────────────────────────────────

interface TitleNote { fits: boolean; note: string; better: string | null }
const readNote = (s: string | null): TitleNote | null => {
  try {
    return s ? (JSON.parse(s) as TitleNote) : null;
  } catch {
    return null;
  }
};

/** The output block, as the seed lays it out: header, numbered sources, total. */
export function outputBlock(c: Compilation, typical: number): string {
  const order = c.playOrder?.length ? c.playOrder : c.sources.map((s) => s.id);
  const byId = new Map(c.sources.map((s) => [s.id, s]));
  const list = order.map((id) => byId.get(id)).filter((s): s is Compilation["sources"][number] => Boolean(s));
  const total = list.reduce((a, s) => a + (s.runtime ?? typical), 0);
  const est = list.some((s) => s.runtime === null);
  return [
    compilationLine(c),
    "",
    ...list.map((s, i) => `${i + 1}. ${s.title} — ${s.runtime !== null ? clock(s.runtime) : `~${clock(typical)} (est.)`}`),
    "",
    `Total Source Runtime: ${clock(total)}${est ? " (some estimated)" : ""}`,
  ].join("\n");
}

/** The editor package as one script: intro, then each source with the transition into it. */
export function packageBlock(c: Compilation): string {
  if (c.kind === "sleep") return `Editor Notes:\n${SLEEP_NOTES}`;
  if (!c.intro || !c.playOrder) return "";
  const byId = new Map(c.sources.map((s) => [s.id, s]));
  const out = ["INTRO", c.intro, ""];
  c.playOrder.forEach((id, i) => {
    if (i > 0) out.push(`TRANSITION ${i}`, c.transitions?.[i - 1] ?? "", "");
    out.push(`[ ${i + 1}. ${byId.get(id)?.title ?? id} ]`, "");
  });
  return out.join("\n").trim();
}

const copyBox = (id: string, text: string) =>
  `<div class="spcopy"><pre id="${id}">${esc(text)}</pre><button class="wnbtn" type="button" onclick="var t=document.getElementById('${id}').innerText;navigator.clipboard&&navigator.clipboard.writeText(t).then(()=>{this.textContent='✓ Copied'})">Copy</button></div>`;

const thumbUrl = (id: string, size: "hqdefault" | "maxresdefault" | "mqdefault" = "hqdefault") => (/^[\w-]{11}$/.test(id) ? `https://i.ytimg.com/vi/${id}/${size}.jpg` : "");

/**
 * The thumbnail to reuse: its most-viewed source's not used before (each
 * thumbnail once, ever), chosen when it was planned and changeable here.
 */
function thumbPanel(c: Compilation, used: UsedThumb[]): string {
  if (!c.sources.length) return "";
  const elsewhere = new Map(used.filter((t) => t.compilationId !== c.id).map((t) => [t.videoId, t.label]));
  const rec = thumbPick(c.sources, new Set(elsewhere.keys()));
  const shown = c.sources.find((s) => s.id === c.thumb) ?? null;
  const big = shown ?? rec;
  const head = big
    ? `<div class="spthumb"><a href="${esc(thumbUrl(big.id, "maxresdefault"))}" target="_blank" rel="noopener"><img src="${esc(thumbUrl(big.id))}" alt="" loading="lazy" referrerpolicy="no-referrer"></a>
        <div><p><b>${esc(big.title)}</b></p><p class="hint" style="padding:0">${big.views !== null ? `${esc(compactViews(big.views))} views · ` : ""}${shown ? "this compilation's thumbnail" : "recommended: its most-viewed source whose thumbnail hasn't been used"}</p>
        ${shown ? "" : `<form method="post" action="/story-lab/specular/${c.id}/thumb"><input type="hidden" name="video" value="${esc(big.id)}"><button class="wnbtn go">Use this thumbnail</button></form>`}
        <p class="hint" style="padding:0"><a href="${esc(thumbUrl(big.id, "maxresdefault"))}" target="_blank" rel="noopener">Open it full size</a> to save it.</p></div></div>`
    : `<p class="hint" style="padding:0">Every source's thumbnail has been used on another compilation. Make a new one.</p>`;
  const list = [...c.sources].sort((a, b) => (b.views ?? -1) - (a.views ?? -1)).map((s) => {
    const by = elsewhere.get(s.id);
    const act = s.id === c.thumb
      ? `<span class="spok">in use here</span> <form method="post" action="/story-lab/specular/${c.id}/thumb"><input type="hidden" name="video" value=""><button class="wnx" title="Don't use it after all">×</button></form>`
      : by ? `<span class="spwait">used on ${esc(by)}</span>`
      : `<form method="post" action="/story-lab/specular/${c.id}/thumb"><input type="hidden" name="video" value="${esc(s.id)}"><button class="wnbtn">Use</button></form>`;
    return `<li${by ? ' class="used"' : ""}><img src="${esc(thumbUrl(s.id, "mqdefault"))}" alt="" loading="lazy" referrerpolicy="no-referrer"><span class="spt">${esc(s.title)}</span><span class="spv">${s.views !== null ? esc(compactViews(s.views)) : "—"}</span>${act}</li>`;
  }).join("");
  return `<section class="panel"><h2>Thumbnail <span class="sub">— reuse a source's, most-viewed first; each thumbnail is used once, ever</span></h2>${head}<ul class="spthumbs">${list}</ul></section>`;
}

export function renderCompilation(shell: Shell, c: Compilation, d: { typical: number; missing: Compilation["sources"]; writing: boolean; error: string | null; canWrite: boolean; used?: UsedThumb[]; linked?: string; linkErr?: string }): string {
  const note = readNote(c.packageNote);
  const status = c.status === "posted" ? `<span class="spok">Posted${c.inferred ? " · read back from its title" : ""}</span>` : c.status === "planned" ? `<span class="spwait">Planned</span>` : `<span class="spwait">Discarded</span>`;
  let pkg = "";
  if (c.kind === "sleep") pkg = `<section class="panel"><h2>Editor notes</h2><p>${esc(SLEEP_NOTES)}</p><p class="hint" style="padding:0">No intro, transitions or narration for a Sleep.</p></section>`;
  else {
    const body = d.writing
      ? `<p class="spwait big">Reading the ${c.sources.length} scripts and writing the intro and transitions… this page refreshes itself.</p><meta http-equiv="refresh" content="8">`
      : d.missing.length
        ? `<p class="hint" style="padding:0">${d.missing.length === 1 ? "This source has" : `These ${d.missing.length} sources have`} no script to read yet — the intro and transitions are written from the stories themselves, never from titles alone. Link each one here; once the last is in, the package is written by itself.</p>
           <ul class="spmiss">${d.missing.map((s, i) => `<li><span>${esc(s.title)}</span>
             <details class="ualink" data-keep="link-${esc(s.id)}"${i === 0 ? " open" : ""}><summary>Link a script</summary>
               <form class="sform uaform" method="post" action="/story-lab/scripts">
                 <input type="hidden" name="from" value="compilation"><input type="hidden" name="comp" value="${c.id}">
                 <input type="hidden" name="title" value="${esc(s.title)}">
                 <input type="text" name="url" placeholder="Its Google Doc link — shared as “Anyone with the link can view”" autocomplete="off">
                 <div class="or">or</div>
                 <textarea name="text" rows="4" placeholder="Paste the script, with its INTRO / PART 1 / … / OUTRO headers"></textarea>
                 <button class="clear">Link to this video</button>
               </form></details></li>`).join("")}</ul>`
        : !d.canWrite
          ? `<p class="hint" style="padding:0">Writing the intro and transitions needs <code>ANTHROPIC_API_KEY</code> set on the server (Railway → Variables).</p>`
          : "";
    const note$ = note
      ? note.fits
        ? `<p class="spfit ok">✓ Title checked against all ${c.sources.length} scripts: ${esc(note.note)}</p>`
        : `<div class="spfit bad"><p>⚠ The title doesn't fit every source: ${esc(note.note)}</p>${
            note.better
              ? `<form method="post" action="/story-lab/specular/${c.id}/rename"><input type="hidden" name="title" value="${esc(note.better)}"><button class="wnbtn">Use “${esc(note.better)}”</button></form>`
              : ""
          }</div>`
      : "";
    pkg = `<section class="panel" id="package"><h2>Editor package <span class="sub">— the play order, one intro, a transition into each story after the first</span></h2>
      ${d.linked
        ? d.missing.some((s) => s.title === d.linked)
          ? `<div class="scripterr" role="alert">Saved the script for <b>${esc(d.linked)}</b>, but it can't be read yet: it's under 150 words, or missing its INTRO / PART 1 / … headers. Check the Doc is complete and shared, and link it again.</div>`
          : `<div class="rsnote ok"><p>Linked the script for <b>${esc(d.linked)}</b>.${d.missing.length ? ` ${d.missing.length} to go.` : d.writing ? " That was the last one: the package is being written." : ""}</p></div>`
        : ""}
      ${d.linkErr ? `<div class="scripterr" role="alert">${esc(d.linkErr)}</div>` : ""}
      ${d.error ? `<div class="scripterr" role="alert">${esc(d.error)}${d.error.includes("Settings → Keys") ? ` <a href="/settings#keys">Open Settings → Keys</a>` : ""}</div>` : ""}
      ${body}
      ${c.intro && !d.writing ? `${note$}${copyBox("sppkg", packageBlock(c))}` : ""}
      ${
        !d.writing && !d.missing.length && d.canWrite
          ? `<form method="post" action="/story-lab/specular/${c.id}/write" class="spform"><button class="wnbtn go">${c.intro ? "↻ Write it again" : "✍ Write the intro & transitions"}</button></form>`
          : ""
      }
    </section>`;
  }
  const sources = c.sources.length
    ? `<ol class="splist">${(c.playOrder?.length ? c.playOrder.map((id) => c.sources.find((s) => s.id === id)).filter(Boolean) as Compilation["sources"] : c.sources)
        .map((s, i) => sourceRow(s, d.typical, i))
        .join("")}</ol>`
    : `<p class="hint" style="padding:0">Its sources couldn't be read from the title — add them below so later picks don't repeat them.</p>`;
  return layout(
    `${LABEL[c.kind]} ${num3(c.number)}`,
    shell,
    `${pageHeader(`${ICON[c.kind]} ${c.kind === "movie" ? "Movie" : "Sleep"} ${num3(c.number)}`, `<a class="clear secondary" href="/story-lab#specular">Story Lab</a>`)}
    <section class="panel"><h2>${esc(c.title)} ${status}</h2>
      ${copyBox("spout", outputBlock(c, d.typical))}
      ${sources}
      <details class="spedit"><summary>Rename${c.status === "posted" ? " · fix its sources" : ""}${c.status === "planned" ? " · discard" : ""}</summary>
        <form method="post" action="/story-lab/specular/${c.id}/rename" class="spform"><input type="text" name="title" value="${esc(c.title)}" maxlength="300"><button class="wnbtn">Rename</button></form>
        ${
          c.status === "posted"
            ? `<form method="post" action="/story-lab/specular/${c.id}/sources" class="spform col"><label>Its sources — one YouTube link or video id a line</label><textarea name="ids" rows="5">${esc(c.sources.map((s) => s.id).join("\n"))}</textarea><button class="wnbtn">Save sources</button></form>`
            : ""
        }
        ${
          c.status === "planned"
            ? `<form method="post" action="/story-lab/specular/${c.id}/discard" class="spform" onsubmit="return confirm('Discard this ${c.kind === "movie" ? "Movie" : "Sleep"}? Its slot on the calendar opens again.')"><button class="wnbtn warn">Discard</button></form>`
            : ""
        }
      </details>
    </section>
    ${thumbPanel(c, d.used ?? [])}
    ${pkg}`,
  );
}

// ── the catalog page ───────────────────────────────────────────────────────

export function renderSpecularCatalog(
  shell: Shell,
  d: { history: Compilation[]; exclusions: Awaited<ReturnType<typeof listExclusions>>; sources: Source[]; excluded: Array<Source & { reason: string }>; typical: number; msg: string; thumbs?: UsedThumb[] },
): string {
  const titles = [...d.sources, ...d.excluded].sort((a, b) => a.title.localeCompare(b.title));
  const hist = d.history
    .map((c) => `<li><a href="/story-lab/specular/${c.id}">${lineParts(c)}<span class="spwait">${
      c.status === "planned" ? "planned" : c.inferred ? (c.sources.length ? `${c.sources.length} sources read from title` : "sources unknown") : `${c.sources.length} sources`
    }</span></a></li>`)
    .join("");
  const rows = [...d.sources]
    .sort((a, b) => b.published.localeCompare(a.published))
    .map((s) => `<tr><td class="t">${esc(s.title)}</td><td><span class="spch" style="--chink:${channelInk(channelColour(s.channel))}">${esc(shortChannel(s.channel))}</span></td><td>${esc(usDate(s.published))}</td><td>${
      s.runtime !== null ? `${clock(s.runtime)}${s.runtimeFrom && s.runtimeFrom !== "youtube" ? ` <em>${esc(s.runtimeFrom)}</em>` : ""}` : `<em>unknown</em>`
    }</td><td>${s.views !== null ? esc(compactViews(s.views)) : "—"}</td><td>${s.movieUses || ""}</td><td>${s.sleepUses || ""}</td></tr>`)
    .join("");
  return layout(
    "Specular compilations",
    shell,
    `${pageHeader("Specular compilations", `<a class="clear secondary" href="/story-lab#specular">Story Lab</a>`)}
    ${d.msg ? `<div class="ualinked" role="status">${esc(d.msg)}</div>` : ""}
    <datalist id="sptitles">${titles.map((s) => `<option value="${esc(s.title)}">`).join("")}</datalist>
    <section class="panel"><h2>Permanent exclusions <span class="sub">— never selected, for either kind</span></h2>
      <ul class="spex">${d.exclusions
        .map((e) => `<li><b>${esc(e.title ?? e.videoId ?? "")}</b>${e.reason ? `<span>${esc(e.reason)}</span>` : ""}<form method="post" action="/story-lab/specular/exclude/${e.id}/remove"><button class="wnx" title="Take it off the list">×</button></form></li>`)
        .join("") || `<li class="hint">None.</li>`}</ul>
      <form method="post" action="/story-lab/specular/exclude" class="spform"><input type="text" name="title" list="sptitles" placeholder="Video title" required maxlength="300"><input type="text" name="reason" placeholder="Why — e.g. Demonetized" maxlength="200"><button class="wnbtn">Exclude</button></form>
    </section>
    <section class="panel" id="thumbs"><h2>Thumbnails already used <span class="sub">— never recommended again</span></h2>
      <ul class="spthumbs">${(d.thumbs ?? [])
        .map((t) => `<li><img src="${esc(thumbUrl(t.videoId, "mqdefault"))}" alt="" loading="lazy" referrerpolicy="no-referrer"><span class="spt">${esc(t.title ?? t.videoId)}</span><span class="spwait">${t.compilationId ? `<a href="/story-lab/specular/${t.compilationId}">${esc(t.label)}</a>` : esc(t.note || t.label)}</span>${
          t.compilationId ? "" : `<form method="post" action="/story-lab/specular/thumbs/remove"><input type="hidden" name="video" value="${esc(t.videoId)}"><button class="wnx" title="Take it off the list">×</button></form>`
        }</li>`)
        .join("") || `<li class="hint">None yet.</li>`}</ul>
      <form method="post" action="/story-lab/specular/thumbs" class="spform col"><label>Used before the board kept track — one YouTube link or video id a line</label><textarea name="ids" rows="3" placeholder="https://youtu.be/…"></textarea><input type="text" name="note" placeholder="Where — e.g. Movie 004" maxlength="120"><button class="wnbtn">Add to the list</button></form>
    </section>
    <section class="panel"><h2>Set a runtime <span class="sub">— wins over YouTube's and the script's estimate</span></h2>
      <form method="post" action="/story-lab/specular/runtime" class="spform"><input type="text" name="title" list="sptitles" placeholder="Video title" required maxlength="300"><input type="text" name="runtime" placeholder="24:10" inputmode="numeric" maxlength="9"><button class="wnbtn">Save</button></form>
      <p class="hint" style="padding:0">Minutes:seconds or plain minutes. Leave it empty to clear a runtime typed in by hand.</p>
    </section>
    <section class="panel"><h2>History <span class="sub">— every Movie and Sleep, planned and posted, newest first</span></h2><ul class="sphist">${hist || `<li class="hint">Nothing yet.</li>`}</ul></section>
    <details class="panel spcat"><summary><h2>The catalog <span class="sub">— ${d.sources.length} eligible · typical runtime ${clock(d.typical)}</span></h2></summary>
      <div class="sptable"><table><thead><tr><th>Video</th><th>Channel</th><th>Posted</th><th>Runtime</th><th>Views</th><th>Movies</th><th>Sleeps</th></tr></thead><tbody>${rows}</tbody></table></div>
    </details>`,
  );
}

// ── routes ─────────────────────────────────────────────────────────────────

const KINDS: Kind[] = ["movie", "sleep"];
const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
/** "24:10", "1:02:03" or "24" (minutes) → seconds. */
export function parseRuntime(s: string): number | null {
  const t = s.trim();
  if (!t) return null;
  if (/^\d+(\.\d+)?$/.test(t)) return Math.round(Number(t) * 60);
  const parts = t.split(":").map(Number);
  if (parts.some((n) => !Number.isFinite(n)) || parts.length > 3) return null;
  return parts.reduce((a, n) => a * 60 + n, 0);
}
/** A YouTube link or a bare id → the id. */
export function videoIdOf(s: string): string | null {
  const t = s.trim();
  const m = /(?:v=|youtu\.be\/|shorts\/|embed\/|live\/)([\w-]{11})/.exec(t);
  if (m) return m[1]!;
  return /^[\w-]{11}$/.test(t) ? t : null;
}

export function registerSpecular(app: FastifyInstance, shell: (active: string) => Promise<Shell>, storyLabHtml: () => Promise<string>): void {
  app.post<{ Body: Record<string, string | undefined> }>("/story-lab/specular/reroll", async (request, reply) => {
    const kind = request.body?.kind as Kind;
    const combo = str(request.body?.combo).slice(0, 2000);
    if (KINDS.includes(kind) && combo) await addSkip(kind, combo);
    // A fetch gets the page back to swap the card in; a plain form goes back to the panel.
    if (String(request.headers.accept ?? "").startsWith("text/html") && request.headers["sec-fetch-mode"] === "cors") return reply.type("text/html").send(await storyLabHtml());
    return reply.redirect("/story-lab#specular");
  });

  app.post<{ Body: Record<string, string | undefined> }>("/story-lab/specular/use", async (request, reply) => {
    const kind = request.body?.kind as Kind;
    const combo = str(request.body?.combo);
    if (!KINDS.includes(kind) || !combo) return reply.redirect("/story-lab#specular");
    const { sources } = await loadCatalog();
    const { picks, slot: nextSlot } = await picksFor(kind, sources);
    const pick = picks.find((p) => p.combo === combo);
    if (!pick) return reply.redirect("/story-lab#specular");
    // The day picked on the card (the next free slot unless changed): from today on, and not one already holding this kind.
    const slot = safeDate(request.body?.slot) ?? nextSlot;
    const { taken } = await takenDays(kind);
    const name = kind === "movie" ? "Movie" : "Sleep";
    if (slot < todayOrg()) return reply.redirect(`/story-lab/specular?msg=${encodeURIComponent(`${usDate(slot)} has passed: pick today or a later day for the ${name}.`)}`);
    if (slot !== nextSlot && taken.has(slot)) return reply.redirect(`/story-lab/specular?msg=${encodeURIComponent(`${usDate(slot)} already has a ${name}: pick another day, or discard that one first.`)}`);
    const id = await planCompilation(pick, slot);
    if (kind === "movie" && canWritePackages()) {
      const [c] = await listCompilations({ id });
      if (c && !(await missingTexts(c)).length) startPackage(id);
    }
    return reply.redirect(`/story-lab/specular/${id}`);
  });

  app.post<{ Body: Record<string, string | undefined> }>("/story-lab/specular/shift", async (request, reply) => {
    const kind = request.body?.kind;
    const kinds: Kind[] = kind === "movie" || kind === "sleep" ? [kind] : KINDS;
    const days = request.body?.days === "-1" ? -1 : request.body?.days === "1" ? 1 : 0;
    const from = safeDate(request.body?.from);
    const back = (m: string) => reply.redirect(`/story-lab?spmsg=${encodeURIComponent(m)}#specular`);
    if (!days || !from) return back("Pick a day to move from, then a day later or earlier.");
    const what = kinds.length === 2 ? "compilation" : kinds[0] === "movie" ? "Movie" : "Sleep";
    const r = await shiftCompilations(kinds, from, days);
    if ("error" in r) {
      const name = r.kind === "movie" ? "Movie" : "Sleep";
      return back(r.error === "past"
        ? `Nothing moved: a ${name} would land on ${usDate(r.day)}, which has passed. Move from a later day.`
        : `Nothing moved: ${usDate(r.day)} already has a ${name} that isn't moving. Move from an earlier day, or discard that one first.`);
    }
    if (!r.moved) return back(`No planned ${what} on ${usDate(from)} or after: nothing to move.`);
    return back(`Moved ${r.moved} planned ${what}${r.moved === 1 ? "" : "s"} from ${usDate(from)} on, a day ${days > 0 ? "later" : "earlier"}, calendar and all. ${days > 0 ? "← A day earlier" : "A day later →"} undoes it.`);
  });

  app.get("/story-lab/specular", async (request, reply) => {
    const [s, history, exclusions, catalog, thumbs] = await Promise.all([shell("storylab"), listCompilations({ limit: 400 }), listExclusions(), loadCatalog(), listUsedThumbs()]);
    const msg = str((request.query as Record<string, unknown>)?.msg).slice(0, 200);
    return reply.type("text/html").send(
      renderSpecularCatalog(s, { history: history.filter((c) => c.status !== "discarded"), exclusions, sources: catalog.sources, excluded: catalog.excluded, typical: typicalRuntime(catalog.sources), msg, thumbs }),
    );
  });

  app.get<{ Params: { id: string }; Querystring: { linked?: string; linkerr?: string } }>("/story-lab/specular/:id", async (request, reply) => {
    const id = Number(request.params.id);
    const [c] = Number.isInteger(id) && id > 0 ? await listCompilations({ id }) : [];
    if (!c) return reply.redirect("/story-lab/specular");
    const [s, catalog, missing, used] = await Promise.all([shell("storylab"), loadCatalog(), c.kind === "movie" ? missingTexts(c) : Promise.resolve([]), listUsedThumbs()]);
    // The catalog's runtime where YouTube's isn't known: the script's length, or one typed in.
    const known = new Map([...catalog.sources, ...catalog.excluded].map((x) => [x.id, x]));
    c.sources = c.sources.map((x) => (x.runtime === null && known.get(x.id)?.runtime ? { ...x, runtime: known.get(x.id)!.runtime, runtimeFrom: known.get(x.id)!.runtimeFrom } : x));
    return reply.type("text/html").send(
      renderCompilation(s, c, {
        typical: typicalRuntime(catalog.sources), missing, writing: writing.has(id), error: failed.get(id) ?? null, canWrite: canWritePackages(), used,
        linked: str(request.query.linked).slice(0, 300), linkErr: str(request.query.linkerr).slice(0, 400),
      }),
    );
  });

  app.post<{ Params: { id: string } }>("/story-lab/specular/:id/write", async (request, reply) => {
    const id = Number(request.params.id);
    if (Number.isInteger(id) && id > 0 && canWritePackages()) startPackage(id);
    return reply.redirect(`/story-lab/specular/${id}`);
  });

  app.post<{ Params: { id: string }; Body: Record<string, string | undefined> }>("/story-lab/specular/:id/rename", async (request, reply) => {
    const id = Number(request.params.id);
    const title = str(request.body?.title).slice(0, 300);
    if (Number.isInteger(id) && id > 0 && title) await renameCompilation(id, title);
    return reply.redirect(`/story-lab/specular/${id}`);
  });

  app.post<{ Params: { id: string } }>("/story-lab/specular/:id/discard", async (request, reply) => {
    const id = Number(request.params.id);
    if (Number.isInteger(id) && id > 0) await discardCompilation(id);
    return reply.redirect("/story-lab#specular");
  });

  app.post<{ Params: { id: string }; Body: Record<string, string | undefined> }>("/story-lab/specular/:id/sources", async (request, reply) => {
    const id = Number(request.params.id);
    const { sources, excluded } = await loadCatalog();
    const known = new Set([...sources, ...excluded].map((s) => s.id));
    const ids = [...new Set(str(request.body?.ids).split(/[\s,]+/).map(videoIdOf).filter((v): v is string => Boolean(v && known.has(v))))];
    if (Number.isInteger(id) && id > 0) await setSources(id, ids.slice(0, 40));
    return reply.redirect(`/story-lab/specular/${id}`);
  });

  // A compilation's thumbnail: one of its own sources', not used by another (empty: none).
  app.post<{ Params: { id: string }; Body: Record<string, string | undefined> }>("/story-lab/specular/:id/thumb", async (request, reply) => {
    const id = Number(request.params.id);
    const [c] = Number.isInteger(id) && id > 0 ? await listCompilations({ id }) : [];
    if (!c) return reply.redirect("/story-lab/specular");
    const video = str(request.body?.video);
    if (!video || c.sources.some((s) => s.id === video)) {
      const ok = await setThumb(id, video || null);
      // The thumbnail rules the title: a planned Movie's title now names its thumbnail's source first.
      if (ok && video && c.kind === "movie" && c.status === "planned") {
        const { sources } = await loadCatalog();
        const full = c.sources.map((x) => sources.find((s) => s.id === x.id) ?? { ...x, movieUses: 0, sleepUses: 0 });
        const title = retitle(c.concept, full as Source[], video);
        if (title && title !== c.title) await renameCompilation(id, title);
      }
    }
    return reply.redirect(`/story-lab/specular/${id}`);
  });
  app.post<{ Body: Record<string, string | undefined> }>("/story-lab/specular/thumbs", async (request, reply) => {
    const ids = [...new Set(str(request.body?.ids).split(/\s+/).map(videoIdOf).filter((v): v is string => Boolean(v)))].slice(0, 100);
    const n = ids.length ? await addUsedThumbs(ids, str(request.body?.note).slice(0, 120)) : 0;
    return reply.redirect(`${back(n ? `Added ${n} thumbnail${n === 1 ? "" : "s"} to the used list.` : "Nothing new to add — paste YouTube links or video ids.")}#thumbs`);
  });
  app.post<{ Body: Record<string, string | undefined> }>("/story-lab/specular/thumbs/remove", async (request, reply) => {
    const video = videoIdOf(str(request.body?.video));
    if (video) await removeUsedThumb(video);
    return reply.redirect("/story-lab/specular#thumbs");
  });

  const findByTitle = async (title: string) => {
    const { sources, excluded } = await loadCatalog();
    const t = title.toLowerCase().replace(/[^a-z0-9]+/g, "");
    return [...sources, ...excluded].find((s) => s.title.toLowerCase().replace(/[^a-z0-9]+/g, "") === t) ?? null;
  };
  const back = (msg: string) => `/story-lab/specular?msg=${encodeURIComponent(msg)}`;

  app.post<{ Body: Record<string, string | undefined> }>("/story-lab/specular/exclude", async (request, reply) => {
    const title = str(request.body?.title).slice(0, 300);
    if (!title) return reply.redirect("/story-lab/specular");
    const found = await findByTitle(title);
    await addExclusion({ videoId: found?.id ?? null, title: found?.title ?? title, reason: str(request.body?.reason).slice(0, 200) });
    return reply.redirect(back(`Excluded “${found?.title ?? title}”${found ? "" : " — not in the catalog yet; it'll be left out when it is"}.`));
  });
  app.post<{ Params: { id: string } }>("/story-lab/specular/exclude/:id/remove", async (request, reply) => {
    const id = Number(request.params.id);
    if (Number.isInteger(id) && id > 0) await removeExclusion(id);
    return reply.redirect("/story-lab/specular");
  });

  app.post<{ Body: Record<string, string | undefined> }>("/story-lab/specular/runtime", async (request, reply) => {
    const found = await findByTitle(str(request.body?.title));
    if (!found) return reply.redirect(back("No video with that title in the catalog."));
    const raw = str(request.body?.runtime);
    const secs = parseRuntime(raw);
    if (raw && (secs === null || secs < 60 || secs > 6 * 3600)) return reply.redirect(back("That runtime didn't read — try 24:10 or 24."));
    await setRuntime(found.id, secs);
    return reply.redirect(back(secs ? `${found.title}: ${clock(secs)}.` : `${found.title}: back to its own runtime.`));
  });
}
