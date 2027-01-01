/**
 * Bulk scripts: many scripts pasted into one box (and Google Doc links, one
 * per line), split into one script each and matched to its video.
 *
 * Splitting: a line of only ---, === or *** separates scripts, when there are
 * any; otherwise each script starts at its title, the line just above its
 * INTRO header. A Google Doc link on its own line is a script to read (any
 * words before it on the line are its title).
 *
 * Matching, for each script's title: a video # in it (MAN-034) is that video;
 * otherwise the closest title among the board's videos and the Stories
 * uploads with no script, when most of the words are shared. Two scripts
 * never take the same video. Pure: the route reads the docs and the
 * candidates, and saves what's confirmed.
 */
import { titleOverlap } from "./postcheck.js";

export interface Pasted { title: string; body: string }
export interface DocLink { url: string; title: string }

/** A video # in a title: MAN-034, ANI-7. */
export const CODE = /\b([A-Z]{2,6}-\d{1,4})\b/;
const SEPARATOR = /^\s*(-{3,}|={3,}|\*{3,}|_{3,}|#{3,})\s*$/;
const INTRO = /^\s*(?:\[\s*(?:SECTION\s*[—-]\s*)?INTRO\b[^\]]*\]|\**\s*INTRO(?:DUCTION)?\s*:?\s*\**\s*\.?)\s*$/i;
const HEADER = /^\s*(?:\[?\s*(?:SECTION\s*[—-]\s*)?(?:INTRO|OUTRO|PAR[TR]\s*-?\s*\d+|FINAL CASE|VERDICT\/OUTRO)\b[^\]]*\]?)\s*:?\s*$/i;
const DOC = /https?:\/\/docs\.google\.com\/document\/d\/[\w-]+[^\s]*/i;

/** A title as written at the top of a script: no "Title:", markdown or quotes. */
export function cleanTitle(line: string): string {
  const wrap = (x: string) => x.replace(/^[\s*_"“”']+|[\s*_"“”']+$/g, "");
  let t = wrap(line.replace(/^\s*#+\s*/, ""));
  t = wrap(t.replace(/^(?:title|video|script)\s*[:—-]\s*/i, ""));
  t = wrap(t.replace(/\s*[—-]\s*(?:script|final|draft)\s*$/i, ""));
  return t.replace(/\s+/g, " ").trim().slice(0, 200);
}

/** One script from a block of lines: its title (the first line that isn't a section header) and the rest. */
function pieceOf(lines: string[]): Pasted | null {
  const i = lines.findIndex((l) => l.trim());
  if (i < 0) return null;
  const first = lines[i]!;
  const isTitle = !HEADER.test(first) && first.trim().length <= 160;
  const title = isTitle ? cleanTitle(first) : "";
  const body = (isTitle ? lines.slice(i + 1) : lines.slice(i)).join("\n").trim();
  return body ? { title, body } : null;
}

/** Split what was pasted into scripts, and the Google Doc links to read. */
export function splitPaste(text: string): { scripts: Pasted[]; links: DocLink[] } {
  const links: DocLink[] = [];
  const rest: string[] = [];
  for (const line of text.replace(/\r\n?/g, "\n").split("\n")) {
    const m = DOC.exec(line);
    // A link on its own line (words before it are its title) is a doc to read; a link inside a script stays part of it.
    const before = m ? line.slice(0, m.index).trim() : "";
    const after = m ? line.slice(m.index + m[0].length).trim() : "";
    if (m && !after && before.length <= 160) {
      links.push({ url: m[0], title: cleanTitle(before.replace(/[:—-]\s*$/, "")) });
      continue;
    }
    rest.push(line);
  }
  const blocks: string[][] = [];
  if (rest.some((l) => SEPARATOR.test(l))) {
    let cur: string[] = [];
    for (const l of rest) {
      if (SEPARATOR.test(l)) { blocks.push(cur); cur = []; } else cur.push(l);
    }
    blocks.push(cur);
  } else {
    // Each script starts at its title: the last non-empty line above an INTRO header.
    const intros = rest.map((l, i) => (INTRO.test(l) ? i : -1)).filter((i) => i >= 0);
    if (!intros.length) blocks.push(rest);
    else {
      const starts: number[] = [];
      let floor = 0;
      for (const at of intros) {
        let t = at - 1;
        while (t >= floor && !rest[t]!.trim()) t--;
        const start = t >= floor && !HEADER.test(rest[t]!) && rest[t]!.trim().length <= 160 ? t : at;
        starts.push(start);
        floor = at + 1;
      }
      if (starts[0]! > 0 && rest.slice(0, starts[0]).some((l) => l.trim())) starts.unshift(0);
      starts.forEach((s, k) => blocks.push(rest.slice(s, starts[k + 1] ?? rest.length)));
    }
  }
  return { scripts: blocks.map(pieceOf).filter((p): p is Pasted => p !== null && p.body.split(/\s+/).length >= 20), links };
}

/** What a script can go to: a video on the board, or a Stories upload with no script. */
export type Target =
  | { kind: "video"; id: number; code: string | null; title: string; channel: string | null; airDate: string | null; hasScript: boolean }
  | { kind: "upload"; title: string; channel: string };

export const targetKey = (t: Target) => (t.kind === "video" ? `r:${t.id}` : `u:${t.title}`);

export interface Match {
  /** The best target, or null when nothing's close enough. */
  target: Target | null;
  /** How: the video #, or the share of the title's words. */
  why: string;
  /** Another target nearly as close: worth a look. */
  unsure: boolean;
  /** The next closest, to offer in the picker. */
  others: Target[];
}

/** Close enough to be the same video's title. */
export const MATCH_AT = 0.6;

/**
 * Match each script to a target, best pairs first, each target once. A video
 * that already has a script is matched only when nothing without one is as
 * close (it gets another script, not a lost one).
 */
export function matchScripts(titles: string[], targets: Target[]): Match[] {
  const out: Match[] = titles.map(() => ({ target: null, why: "no video with a title close enough", unsure: false, others: [] }));
  const pairs: Array<{ i: number; t: Target; score: number; why: string }> = [];
  titles.forEach((title, i) => {
    const code = CODE.exec(title)?.[1]?.toUpperCase();
    const scored = targets.map((t) => {
      if (code && t.kind === "video" && t.code?.toUpperCase() === code) return { t, score: 2, why: `its video # ${code}` };
      const o = titleOverlap(title.replace(CODE, ""), t.title);
      // A video that already has its script counts for a little less, so one still waiting wins a tie.
      return { t, score: o - (t.kind === "video" && t.hasScript ? 0.05 : 0), why: `${Math.round(o * 100)}% of the title's words` };
    }).sort((a, b) => b.score - a.score);
    out[i]!.others = scored.filter((x) => x.score >= 0.3).slice(0, 6).map((x) => x.t);
    for (const x of scored.slice(0, 6)) if (x.score >= MATCH_AT) pairs.push({ i, t: x.t, score: x.score, why: x.why });
    const [a, b] = scored;
    out[i]!.unsure = Boolean(a && b && a.score >= MATCH_AT && a.score < 2 && a.score - b.score < 0.1);
  });
  pairs.sort((a, b) => b.score - a.score);
  const taken = new Set<string>();
  for (const p of pairs) {
    if (out[p.i]!.target || taken.has(targetKey(p.t))) continue;
    out[p.i]!.target = p.t;
    out[p.i]!.why = p.why;
    taken.add(targetKey(p.t));
  }
  return out;
}
