/**
 * Bulk add scripts: one box to paste many scripts (and Google Doc links)
 * into, then a preview of which video each one goes to — change any, keep
 * one in Story Lab only, or skip it — and one button that saves them all.
 */
import { esc } from "../html.js";
import { channelColour, layout, pageHeader, type Shell } from "../page.js";
import { usDate } from "../../parse/derive.js";
import { type Match, type Target, targetKey } from "../bulkscripts.js";

export interface BulkPiece {
  title: string;
  body: string;
  url: string | null;
  /** Couldn't be read (a private doc): said, and left out. */
  error: string | null;
  match: Match | null;
}

const words = (t: string) => t.split(/\s+/).filter(Boolean).length;

function targetLabel(t: Target): string {
  if (t.kind === "upload") return `${t.title} — ${t.channel.replace(/^Specular /, "")}, uploaded, no script yet`;
  const bits = [t.code, t.title].filter(Boolean).join(" · ");
  const where = [t.channel?.replace(/^Specular /, ""), t.airDate ? usDate(t.airDate) : "not scheduled"].filter(Boolean).join(", ");
  return `${bits} — ${where}${t.hasScript ? " (already has a script)" : ""}`;
}

/** The paste box, with what the last save did. */
export function renderBulkScripts(shell: Shell, v: { done: number; skipped: number; text?: string; error?: string }): string {
  const header = pageHeader("Bulk add scripts", `<a class="clear secondary" href="/story-lab#scripts">← Story Lab</a>`);
  const note = v.done || v.skipped
    ? `<div class="rsnote ok"><p><b>Saved.</b> ${v.done} script${v.done === 1 ? "" : "s"} added${v.skipped ? `, ${v.skipped} skipped` : ""}. Each video with one now counts as having its script.</p></div>`
    : v.error ? `<div class="scripterr" role="alert">${esc(v.error)}</div>` : "";
  return layout("Bulk add scripts", shell, `${header}${note}
    <form method="post" action="/scripts/bulk/preview" class="panel bkform">
      <p class="hint" style="padding:0">Paste as many scripts as you like: full scripts one after another, Google Doc links (one per line, shared as “Anyone with the link can view”), or both. Each script's title goes on the line above its <b>INTRO</b>; put a line of <b>---</b> between scripts if they have no INTRO header. A video # in the title (MAN-034) matches that video exactly. You'll see where each one goes before anything's saved.</p>
      <textarea name="text" rows="18" required placeholder="What If Gojo Raised Yuji?&#10;INTRO&#10;…&#10;PART 1&#10;…&#10;OUTRO&#10;…&#10;&#10;MAN-035 What If Saitama Joined The Hunter Association?&#10;INTRO&#10;…&#10;&#10;https://docs.google.com/document/d/…">${esc(v.text ?? "")}</textarea>
      <button class="clear">Match them to their videos</button>
    </form>`);
}

/** Where each script goes, to check and change, and the one button that saves them. */
export function renderBulkPreview(shell: Shell, pieces: BulkPiece[]): string {
  const header = pageHeader("Bulk add scripts", `<a class="clear secondary" href="/scripts/bulk">← Start again</a>`);
  const ok = pieces.filter((p) => !p.error);
  const matched = ok.filter((p) => p.match?.target).length;
  const rows = pieces.map((p, i) => {
    if (p.error) {
      return `<div class="bkrow bad"><div class="bkhead"><b>${esc(p.title || p.url || "A doc")}</b><span class="bvs late">Couldn't read it</span></div><p class="hint" style="padding:0">${esc(p.error)}</p></div>`;
    }
    const m = p.match!;
    const best = m.target;
    const seen = new Set<string>();
    const opts = [best, ...m.others].filter((t): t is Target => Boolean(t)).filter((t) => (seen.has(targetKey(t)) ? false : (seen.add(targetKey(t)), true)));
    const options = [
      ...opts.map((t) => `<option value="${esc(targetKey(t))}"${best && targetKey(t) === targetKey(best) ? " selected" : ""}>${esc(targetLabel(t))}</option>`),
      p.title ? `<option value="lab"${best ? "" : " selected"}>Keep it in Story Lab only, as “${esc(p.title)}”</option>` : "",
      `<option value="skip"${best || p.title ? "" : " selected"}>Skip it</option>`,
    ].join("");
    const tone = best ? (m.unsure ? "warn" : "ok") : "wait";
    const status = best ? (m.unsure ? "Check this one" : "Matched") : "No match";
    return `<div class="bkrow" style="--ch:${channelColour(best?.channel ?? null)}">
      <div class="bkhead"><b>${esc(p.title || "(no title line)")}</b><span class="bvs ${tone}">${status}</span><small>${words(p.body).toLocaleString("en-US")} words${p.url ? " · from a Google Doc" : ""}${best ? ` · by ${esc(m.why)}` : ""}</small></div>
      <label class="bkto">Goes to <select name="p${i}_to">${options}</select></label>
      <input type="hidden" name="p${i}_title" value="${esc(p.title)}"><input type="hidden" name="p${i}_url" value="${esc(p.url ?? "")}">
      <details class="bkbody" data-keep="bk-${i}"><summary>See or edit the script</summary><textarea name="p${i}_body" rows="10">${esc(p.body)}</textarea></details>
    </div>`;
  }).join("");
  return layout("Bulk add scripts", shell, `${header}
    <form method="post" action="/scripts/bulk/save" class="bkpreview">
      <input type="hidden" name="n" value="${pieces.length}">
      <section class="panel">
        <h2>${ok.length} script${ok.length === 1 ? "" : "s"} <span class="sub">— ${matched} matched to a video${ok.length - matched ? `, ${ok.length - matched} to sort out` : ""}${pieces.length - ok.length ? `, ${pieces.length - ok.length} couldn't be read` : ""}</span></h2>
        <p class="hint" style="padding:0">Check where each one goes; pick another video, keep it in Story Lab only, or skip it. Nothing's saved until you press the button.</p>
        <div class="bklist">${rows || `<div class="empty">No scripts found in what you pasted.</div>`}</div>
      </section>
      ${ok.length ? `<section class="panel rsapply"><button class="clear">Save ${ok.length === 1 ? "it" : `all ${ok.length}`}</button></section>` : ""}
    </form>`);
}
