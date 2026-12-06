/**
 * Title check: how close a title you're thinking of is to every video
 * already made or on the board, on any channel, as a percentage with the
 * reason.
 *
 * Words alone get it wrong both ways. "What If Doctor Doom Raised
 * Homelander?" and "What If Homelander Was Doctor Doom's Son?" share few
 * words but are the same video; "…Spider-Man Raised Homelander?" shares most
 * of them but is a different one. So each title is read for its premise:
 *
 *   who's in it   characters, worlds and powers the lore knows (Story Lab's
 *                 aliases: "Dr. Doom" is Doctor Doom), and other names written
 *                 with capitals, as whole names
 *   what happens  the relation between them, with roles: X raised Y (= Y was
 *                 X's son = Y raised by X), X fought Y (either way round), X
 *                 was in Y, X had Y's powers, could X survive Y, X trained Y…
 *
 * and scored:
 *
 *   same words                                   100
 *   same premise, same roles, different words     99
 *   …with a version or part on one side           81   (God Emperor Doom; Endgame for the MCU)
 *   …on both sides                                63
 *   same premise with the roles swapped           75   (Homelander raised Doom)
 *   same two characters, a different premise      65
 *   same premise, one character changed          50   (Spider-Man raised Homelander)
 *   …where the world is the story                 35   (Doom in One Piece, for Doom in the MCU)
 *   two characters in common, nothing else        40
 *   one character in common, nothing else         25
 *
 * When both premises are read, they decide. Otherwise it's never below what
 * the shared words say (scaled so only near-identical wording comes close to
 * 100); two different premises that happen to share words stop at 45. Pure, and each title is read once and kept.
 */
import { HEROES, POWERS, WORLDS } from "./stories/lore.js";

export interface TitleRef {
  /** Where it is: an upload on YouTube, or a video on the board. */
  kind: "upload" | "board";
  title: string;
  channel: string;
  /** The board's record, for a link. */
  id?: number;
  /** The upload's link. */
  url?: string;
  /** Uploaded, or its air day: YYYY-MM-DD. */
  day?: string | null;
}

export interface TitleMatch extends TitleRef {
  score: number;
  reason: string;
}

/** Two titles whose premises were both read and differ: their shared words can't take them past this. */
const WORDS_CAP_DIFFERENT = 45;
/** Below this a match isn't shown: some words in common, nothing more. */
export const SHOW_FROM = 30;
/** From here a title is the same video, or as good as. */
export const TOO_CLOSE = 90;
/** From here it's close: say what it shares. */
export const CLOSE = 60;

type Kind = "parent" | "mentor" | "versus" | "insert" | "powers" | "survive" | "replace" | "married" | "met" | "killed" | "became";

/** A relation's name as a reason says it, with its roles. */
const SAY: Record<Kind, (a: string, b: string) => string> = {
  parent: (a, b) => `${a} raises ${b}`,
  mentor: (a, b) => `${a} trains ${b}`,
  versus: (a, b) => `${a} against ${b}`,
  insert: (a, b) => `${a} in ${b}`,
  powers: (a, b) => `${a} with ${b}'s powers`,
  survive: (a, b) => `${a} surviving ${b}`,
  replace: (a, b) => `${a} replaces ${b}`,
  married: (a, b) => `${a} marries ${b}`,
  met: (a, b) => `${a} meets ${b}`,
  killed: (a, b) => `${a} kills ${b}`,
  became: (a, b) => `${a} becomes ${b}`,
};
const SYMMETRIC = new Set<Kind>(["versus", "married", "met"]);

/**
 * The relation patterns, over a title with its names replaced by @0, @1…
 * in the order they appear. `a`/`b` say which capture is which role.
 */
const R = (re: string) => new RegExp(re.replace(/A/g, "@(\\d)").replace(/B/g, "@(\\d)").replace(/ /g, "\\s+"));
const PATTERNS: Array<{ kind: Kind; re: RegExp; swap?: boolean }> = [
  // Y was X's son · X's son Y · Y raised by X · X raised Y · X was Y's dad
  { kind: "parent", re: R("B (?:was|is|were|became|as) (?:secretly )?A 's (?:son|daughter|kid|child|baby|heir|boy|girl)"), swap: true },
  { kind: "parent", re: R("B (?:was |were |got )?(?:raised|adopted|parented) by A"), swap: true },
  { kind: "parent", re: R("A (?:raised|adopted|fathered|parented|mothered) B") },
  { kind: "parent", re: R("A (?:was|is|became) B 's (?:dad|father|mom|mother|parent)") },
  { kind: "mentor", re: R("B (?:was |got )?(?:trained|taught|mentored) by A"), swap: true },
  { kind: "mentor", re: R("A (?:trained|taught|mentored) B") },
  { kind: "mentor", re: R("A (?:was|became) B 's (?:mentor|teacher|master|sensei)") },
  { kind: "powers", re: R("A (?:had|got|has|gets|stole|took|with) B 's (?:powers?|abilities|ability|quirk|cursed technique|devil fruit|suit)") },
  { kind: "survive", re: R("(?:could|can|would) A (?:survive|escape|last) (?:in )?(?:the )?B") },
  { kind: "versus", re: R("A (?:vs|versus|fought|fights|fight|battled|against|beat|defeated|destroyed) B") },
  { kind: "versus", re: R("(?:could|can|would) A (?:beat|defeat|kill|destroy|stop|win against) B") },
  { kind: "killed", re: R("A (?:killed|murdered|ate) B") },
  { kind: "married", re: R("A (?:married|dated|marries|dates) B") },
  { kind: "replace", re: R("A (?:replaced|replaces) B") },
  { kind: "replace", re: R("A (?:took|takes) B 's place") },
  { kind: "met", re: R("A (?:met|meets|meeting) B") },
  { kind: "insert", re: R("A (?:was|were|is|went|got sent|ended up|lived|joined|enrolled|appeared|showed up)(?: sent)? (?:in|into|to|at)? ?(?:the )?B") },
  { kind: "insert", re: R("A (?:joined|enters|entered|invaded) (?:the )?B") },
  { kind: "insert", re: R("A in (?:the )?B") },
  { kind: "became", re: R("A (?:was|became|is|were) (?:a |an |the )?B") },
];

/** A character's home world, as a name id ("h:gojo" → "w:jujutsu"): the same crossover either way. */
const HOME = new Map(HEROES.filter((h) => h.home).map((h) => [`h:${h.id}`, `w:${h.home}`]));
const worldOf = (id: string) => HOME.get(id) ?? id;

/**
 * Whether a world's alias names the world itself ("MCU" for The MCU, "JJK"
 * for Jujutsu Kaisen) rather than a part of it or someone in it ("Endgame",
 * "Avengers", "Thanos", "Shibuya"). Story Lab counts both as the world; here
 * only the first is the same thing, the second just related.
 */
function namesItself(name: string, alias: string): boolean {
  const n = normTitle(name).replace(/^the /, ""), a = normTitle(alias).replace(/^the /, "");
  const initials = n.split(" ").map((w) => w[0]).join("");
  return a === n || a === initials || (a.length > 3 && (n.includes(a) || a.includes(n)));
}

/** Every name the lore knows, longest first, so "Doctor Doom" wins over "Doom". `general`: it names the thing itself. */
const LORE: Array<{ id: string; name: string; alias: string; general: boolean }> = [
  ...HEROES.flatMap((h) => [h.name, ...h.aliases].map((alias) => ({ id: `h:${h.id}`, name: h.name, alias, general: true }))),
  ...WORLDS.flatMap((w) => [w.name, ...w.aliases].map((alias) => ({ id: `w:${w.id}`, name: w.name, alias, general: namesItself(w.name, alias) }))),
  ...POWERS.flatMap((p) => [p.name, ...p.aliases].map((alias) => ({ id: `p:${p.id}`, name: p.name, alias, general: true }))),
].sort((a, b) => b.alias.length - a.alias.length);
const LORE_RE = LORE.map((l) => ({ ...l, re: new RegExp(`\\b${l.alias.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/[- ]/g, "[- ]?")}\\b`, "gi") }));

/** Words that start a title or join it, never a name on their own. */
const FILLER = new Set(
  ("a an the of to in on at into and or but vs versus x is was were be been being am are what if could would should can will how why who when where which " +
    "had has have got get gets with without by for from as his her their its he she they it this that there then than so just only every all " +
    "full movie part episode story stories explained reaction ranked tier list secretly actually really")
    .split(" "),
);
const STEM = (w: string) => w.replace(/(?:ing|ed|es|s)$/, "") || w;

/** A title, normalised for comparing: lowercase, "Dr." is "Doctor", punctuation gone. */
export function normTitle(t: string): string {
  return t.toLowerCase().replace(/[’`]/g, "'").replace(/\bdr\.?\s/g, "doctor ").replace(/&/g, " and ").replace(/'s\b/g, "s").replace(/[^a-z0-9]+/g, " ").trim();
}

/**
 * A name in a title. `id` is what it is (the lore's character or world);
 * `key` is exactly which: the same as `id` for the thing itself, narrower
 * for a version of it ("God Emperor Doom") or a part of it ("Endgame").
 */
interface Mention { id: string; key: string; name: string; at: number; end: number }

export interface Reading {
  norm: string;
  /** Content words, stemmed: what the shared-words score counts. */
  words: Set<string>;
  /** Who's in it, by key ("h:doom", "h:doom+god emperor", "w:mcu/endgame", "n:vought"), in order. */
  names: string[];
  label: Map<string, string>;
  /** Each key's id: what it's a version or part of. */
  idOf: Map<string, string>;
  relation: { kind: Kind; a: string; b: string } | null;
}

/** Words that say what happens: never part of a name, even capitalised ("Raised"). */
const ACTION = new Set(
  ("raised raises adopted fathered parented mothered son daughter kid child baby heir boy girl dad father mom mother parent " +
    "trained taught mentored mentor teacher master sensei power powers abilities ability quirk suit survive survived survives escape escaped last " +
    "fought fights fight battled beat beats defeated defeat destroyed destroy kill kills killed murdered ate stop win wins married marries dated dates " +
    "replaced replaces took takes place met meets meeting joined joins enters entered invaded became becomes went sent ended lived enrolled appeared showed " +
    "reborn reincarnated isekaid trapped stuck lost found saved betrayed hunted catch caught outsmart expose").split(" "),
);

/** Names the lore doesn't know, written with capitals: runs of capitalised words that aren't filler or action ("Gojo", "Mister Sinister"). */
function capitalised(t: string, taken: Array<[number, number]>): Mention[] {
  const out: Mention[] = [];
  let run: Array<{ w: string; at: number; end: number }> = [];
  const flush = () => {
    if (run.length) {
      const name = run.map((x) => x.w).join(" ");
      const id = `n:${normTitle(name)}`;
      out.push({ id, key: id, name, at: run[0]!.at, end: run[run.length - 1]!.end });
    }
    run = [];
  };
  const re = /[A-Za-z][\w-]*(?:'s)?/g;
  for (let m = re.exec(t); m; m = re.exec(t)) {
    const at = m.index, end = at + m[0].length;
    const bare = m[0].replace(/'s$/i, "");
    const word = bare.toLowerCase();
    const isName = /^[A-Z]/.test(bare) && !FILLER.has(word) && !ACTION.has(word) && !taken.some(([a, b]) => at < b && end > a);
    if (!isName) { flush(); continue; }
    run.push({ w: bare, at, end: at + bare.length });
    // A possessive ends the name: "Gojo's Son".
    if (bare !== m[0]) flush();
  }
  flush();
  return out;
}

const cache = new Map<string, Reading>();

/** Read a title once: its words, who's in it, and what happens between them. */
export function readPremise(title: string): Reading {
  const hit = cache.get(title);
  if (hit) return hit;
  const t = title.replace(/[’`]/g, "'").replace(/\bDr\.?\s/gi, "Doctor ");
  const mentions: Mention[] = [];
  const taken: Array<[number, number]> = [];
  for (const l of LORE_RE) {
    l.re.lastIndex = 0;
    for (let m = l.re.exec(t); m; m = l.re.exec(t)) {
      const at = m.index, end = at + m[0].length;
      if (taken.some(([a, b]) => at < b && end > a)) continue;
      taken.push([at, end]);
      mentions.push({ id: l.id, key: l.general ? l.id : `${l.id}/${normTitle(l.alias)}`, name: l.general ? l.name : m[0], at, end });
    }
  }
  // Capitalised words right before a character the lore knows make a version of him: "God Emperor Doom", "Old Man Logan".
  const loose = capitalised(t, taken);
  for (const m of mentions) {
    if (!m.id.startsWith("h:")) continue;
    const q = loose.find((c) => c.end <= m.at && /^\s+$/.test(t.slice(c.end, m.at)));
    if (!q) continue;
    loose.splice(loose.indexOf(q), 1);
    m.key = `${m.key}+${normTitle(q.name)}`;
    m.name = `${q.name} ${t.slice(m.at, m.end)}`;
    m.at = q.at;
  }
  mentions.push(...loose);
  mentions.sort((a, b) => a.at - b.at);
  // The title with each name as @n (n: its place in `names`), for the relation patterns.
  const names: string[] = [];
  const label = new Map<string, string>();
  const idOf = new Map<string, string>();
  let skel = "", from = 0;
  for (const m of mentions) {
    if (!names.includes(m.key)) names.push(m.key);
    label.set(m.key, m.name);
    idOf.set(m.key, m.id);
    skel += `${t.slice(from, m.at)} @${names.indexOf(m.key)} `;
    from = m.end;
  }
  skel += t.slice(from);
  skel = ` ${skel.toLowerCase().replace(/'s\b/g, " 's").replace(/[^a-z0-9@' ]+/g, " ").replace(/\s+/g, " ")} `;
  let relation: Reading["relation"] = null;
  for (const p of PATTERNS) {
    const m = p.re.exec(skel);
    if (!m) continue;
    const x = names[Number(m[1])]!, y = names[Number(m[2])]!;
    if (x === y) continue;
    relation = p.swap ? { kind: p.kind, a: y, b: x } : { kind: p.kind, a: x, b: y };
    break;
  }
  const norm = normTitle(title);
  const words = new Set(norm.split(" ").filter((w) => w && !FILLER.has(w)).map(STEM));
  const r = { norm, words, names, label, idOf, relation };
  if (cache.size > 20_000) cache.clear();
  cache.set(title, r);
  return r;
}

/** Shared words over all words, 0–1. */
function wordOverlap(x: Set<string>, y: Set<string>): number {
  if (!x.size || !y.size) return 0;
  let n = 0;
  for (const w of x) if (y.has(w)) n++;
  return n / (x.size + y.size - n);
}

/** How a role in one title stands to the same role in another: the very same, a version or part of it, or someone else. */
type Level = "same" | "related" | "diff";

/** A premise where the world is the story (dropping a character in): change one side and it's a different video. */
const SETTING = new Set<Kind>(["insert", "survive", "powers", "became"]);
/** What one role being a version or part of the other (not the very same) takes off. */
const RELATED_COST = 18;

/** How close two titles are, 0–100, and why. */
export function titleSimilarity(a: string, b: string): { score: number; reason: string } {
  const x = readPremise(a), y = readPremise(b);
  if (!x.norm || !y.norm) return { score: 0, reason: "" };
  if (x.norm === y.norm) return { score: 100, reason: "The same title." };
  const name = (k: string) => x.label.get(k) ?? y.label.get(k) ?? k;
  const id = (k: string) => x.idOf.get(k) ?? y.idOf.get(k) ?? k;
  const level = (p: string, q: string): Level => (p === q ? "same" : id(p) === id(q) ? "related" : "diff");
  const words = Math.round(wordOverlap(x.words, y.words) * 85);
  const wordsReason = words >= CLOSE ? "Shares most of its words." : "Shares some of its words.";
  let score = 0, reason = "";
  const rx = x.relation, ry = y.relation;
  if (rx && ry && rx.kind === ry.kind) {
    const direct: Level[] = [level(rx.a, ry.a), level(rx.b, ry.b)];
    const cross: Level[] = [level(rx.a, ry.b), level(rx.b, ry.a)];
    const both = (ls: Level[]) => ls.every((l) => l !== "diff");
    const related = (ls: Level[]) => ls.filter((l) => l === "related").length;
    // Where a role is only a version or part of the other's: "God Emperor Doom, not Doctor Doom".
    const notes = (pairs: Array<[string, string]>) => pairs.filter(([p, q]) => p !== q).map(([p, q]) => `${name(q)}, not ${name(p)}`).join("; ");
    if (both(direct) || (SYMMETRIC.has(rx.kind) && both(cross))) {
      const ls = both(direct) ? direct : cross;
      const pairs: Array<[string, string]> = both(direct) ? [[rx.a, ry.a], [rx.b, ry.b]] : [[rx.a, ry.b], [rx.b, ry.a]];
      const n = related(ls);
      score = 99 - RELATED_COST * n;
      reason = n ? `A close premise, ${SAY[ry.kind](name(ry.a), name(ry.b))}: ${notes(pairs)}.` : `The same premise: ${SAY[rx.kind](name(rx.a), name(rx.b))}.`;
    } else if (both(cross)) {
      score = 75 - 10 * related(cross);
      reason = `The same two the other way round: ${SAY[ry.kind](name(ry.a), name(ry.b))}.`;
    } else {
      const levels = [direct[0], direct[1], SYMMETRIC.has(rx.kind) ? cross[0] : "diff", SYMMETRIC.has(rx.kind) ? cross[1] : "diff"];
      const keptAt = levels.findIndex((l) => l !== "diff");
      if (keptAt >= 0) {
        // Named as the other title has it: that's the video being looked at.
        const kept = [ry.a, ry.b, ry.b, ry.a][keptAt]!;
        score = (SETTING.has(rx.kind) ? 35 : 50) - (levels[keptAt] === "related" ? 10 : 0);
        reason = `The same kind of setup with ${name(kept)}, one side changed: ${SAY[ry.kind](name(ry.a), name(ry.b))}.`;
      }
    }
  }
  if (!score) {
    const ids = (r: Reading, ks: string[]) => ks.map((k) => r.idOf.get(k) ?? k);
    const shared = [...new Set(ids(x, x.names))].filter((n) => ids(y, y.names).includes(n));
    const pairX = rx ? [rx.a, rx.b] : x.names.slice(0, 2);
    const pairY = ry ? [ry.a, ry.b] : y.names.slice(0, 2);
    const idsX = ids(x, pairX), idsY = ids(y, pairY);
    const samePair = idsX.length === 2 && idsY.length === 2 && idsX.every((n) => idsY.includes(n));
    const exactPair = samePair && pairX.every((k) => pairY.includes(k));
    const nameOfId = (i: string) => name(y.names.find((k) => (y.idOf.get(k) ?? k) === i) ?? x.names.find((k) => (x.idOf.get(k) ?? k) === i) ?? i);
    if (samePair) [score, reason] = [exactPair ? 65 : 55, `The same two: ${name(pairX[0]!)} and ${name(pairX[1]!)}, in a different story.`];
    else if (idsX.length === 2 && idsY.length === 2 && idsX[0] === idsY[0] && worldOf(idsX[1]!) === worldOf(idsY[1]!)) {
      const w = WORLDS.find((v) => `w:${v.id}` === worldOf(idsX[1]!));
      [score, reason] = [45, `The same crossover: ${name(pairX[0]!)} and ${w?.name ?? name(pairX[1]!)}, another way in.`];
    } else if (shared.length >= 2) [score, reason] = [40, `Shares ${shared.slice(0, 3).map(nameOfId).join(", ")}.`];
    else if (shared.length === 1) [score, reason] = [25, `Also has ${nameOfId(shared[0]!)}.`];
  }
  // When both premises were read, they decide: the same words the other way round are a different video.
  // Otherwise (or when nothing structural matched) the shared words count, and can only raise it.
  const cap = rx && ry ? (score ? score : WORDS_CAP_DIFFERENT) : 100;
  if (Math.min(words, cap) > score) [score, reason] = [Math.min(words, cap), wordsReason];
  return { score, reason };
}

/**
 * Every title close to `q`, closest first: at least SHOW_FROM, at most
 * `limit`, one per title and channel (the board's copy of an upload counts
 * once, the upload kept).
 */
export function similarTitles(q: string, refs: TitleRef[], limit = 8, channel: string | null = null): TitleMatch[] {
  const seen = new Set<string>();
  return refs
    .filter((r) => !channel || r.channel === channel)
    .sort((a, b) => (a.kind === b.kind ? 0 : a.kind === "upload" ? -1 : 1))
    .map((r) => ({ ...r, ...titleSimilarity(q, r.title) }))
    .filter((m) => {
      if (m.score < SHOW_FROM) return false;
      const k = `${m.channel}|${normTitle(m.title)}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    })
    .sort((a, b) => b.score - a.score || (b.day ?? "").localeCompare(a.day ?? ""))
    .slice(0, limit);
}
