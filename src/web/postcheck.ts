/**
 * Deciding whether a scheduled video went up — the pure part of the posting
 * check and of "posted after all". No database here; jobs/postcheck.ts feeds
 * it records and uploads and acts on the answer.
 *
 * A match is never taken on title alone. Each (video, upload) pair is judged
 * on identity evidence:
 *
 *   explicit link   the video's own links name the upload's YouTube id
 *   channel         only uploads on the video's channel are considered
 *   creation        an upload published before the video was even entered
 *                   on the board (less a day of slack) can't be it — that's
 *                   how an old video with the same title used to complete a
 *                   future one
 *   time window     published no more than EARLY_DAYS before its air date
 *                   (early posting is fine, bounded) and no more than
 *                   LATE_DAYS after it (late posting too) — both windows
 *                   can be set by policy
 *   title           shared words, as supporting evidence
 *   uniqueness      no other scheduled video on the channel claims the same
 *                   upload as well, and no second upload fits the video as well
 *
 * and classified:
 *
 *   verified    the video's own link names the upload, and it's inside the
 *               window. Applied quietly.
 *   confirmed   the same title (≥ SAME_TITLE), inside the window, after
 *               creation, and unique both ways. Applied quietly.
 *   probable    a clearly similar title (≥ CLEAR_TITLE) within a day or two of
 *               the air date, after creation, unique. By default NOT applied
 *               (S02-F05): it waits in the review queue, with the video
 *               neither posted nor pushed, unless the studio's policy says
 *               probable matches may clear work.
 *   manual      a person confirmed it in the review queue.
 *   ambiguous   something plausible but not enough: two candidates, a retitle
 *               guess (the channel posted on the day but no title fits), or a
 *               fit that's too early. Not applied: it goes to the review queue
 *               with its evidence, and the video isn't pushed as missed
 *               either while it waits.
 *   unmatched   nothing on the channel could be it: missed, as before.
 *
 * A channel having posted something is not proof a particular video went up.
 */
const FILLER = new Set("a an the of to in on and or vs x is was were be what if could would how full movie".split(" "));
const words = (t: string) =>
  new Set(
    t.toLowerCase().replace(/['’]/g, "").replace(/[^a-z0-9]+/g, " ").split(" ").filter((w) => w && !FILLER.has(w)),
  );

/** Shared words over all words: 1 is the same title, 0 nothing in common. */
export function titleOverlap(a: string, b: string): number {
  const x = words(a), y = words(b);
  if (!x.size || !y.size) return 0;
  let n = 0;
  for (const w of x) if (y.has(w)) n++;
  return n / (x.size + y.size - n);
}

/**
 * Title evidence for identity: shared words, except that two titles naming
 * different numbers (Part 2 / Part 3, Top 10 / Top 5, 2026 / 2027) are
 * different videos however much else they share.
 */
/** A title without the tags channels add after it: "(FNAF)", "[4K]", "| Specular FNAF", "- Full Movie". */
export function withoutTags(t: string): string {
  return t.replace(/\s*(\([^)]*\)|\[[^\]]*\]|\|.*|\s-\s.*)\s*$/g, "").trim() || t;
}

export function identityScore(a: string, b: string): number {
  const nums = (t: string) => new Set(t.match(/\d+/g) ?? []);
  const x = nums(withoutTags(a)), y = nums(withoutTags(b));
  // The better of the raw titles and the titles without trailing tags (a tag isn't a different video).
  const o = Math.max(titleOverlap(a, b), titleOverlap(withoutTags(a), withoutTags(b)));
  if (x.size && y.size && ([...x].some((n) => !y.has(n)) || [...y].some((n) => !x.has(n)))) return Math.min(o, 0.49);
  return o;
}

/** All but the same title. */
export const SAME_TITLE = 0.8;
/** Clearly the same video, retitled a little (punctuation, a word). */
export const CLEAR_TITLE = 0.5;
/** Posted early: at most this many days before its air date. */
export const EARLY_DAYS = 14;
/** Posted late: at most this many days after its air date (S02-F05: an upper bound too). */
export const LATE_DAYS = 14;
export interface Windows { early: number; late: number }
export const DEFAULT_WINDOWS: Windows = { early: EARLY_DAYS, late: LATE_DAYS };
/** A probable match must be this close to the air date. */
export const PROBABLE_DAYS = 2;
/** Slack for "entered on the board after it was posted" (time zones, a late entry). */
export const CREATION_SLACK_DAYS = 1;

export type Confidence = "verified" | "confirmed" | "probable" | "ambiguous" | "unmatched";
/** What clears a video without a person: verified and confirmed, plus probable only when the policy allows. */
export const applies = (c: Confidence, applyProbable = false) => c === "verified" || c === "confirmed" || (applyProbable && c === "probable");

export interface Scheduled {
  id: number;
  title: string;
  /** Its air date, YYYY-MM-DD. Absent in old callers: the window is then not applied. */
  air?: string | null;
  /** When it was entered on the board, YYYY-MM-DD in the studio's zone. */
  created?: string | null;
  /** YouTube ids named in its own links. */
  linkedIds?: string[];
}

export interface Uploaded {
  videoId: string;
  title: string;
  /** Published day, YYYY-MM-DD in the studio's zone. */
  day?: string;
}

export interface Judgement {
  recordId: number;
  confidence: Confidence;
  videoId: string | null;
  score: number;
  /** Upload day minus air day (negative: posted early). */
  dayGap: number | null;
  reasons: string[];
  /** Other uploads that were considered, for the review queue. */
  candidates: Array<{ videoId: string; title: string; score: number; dayGap: number | null }>;
}

const dayNum = (d: string) => Date.parse(`${d}T12:00:00Z`) / 86_400_000;
export const gapDays = (from: string, to: string) => Math.round(dayNum(to) - dayNum(from));

/** Whether an upload is even eligible for a video: time, creation. Reasons when not. */
export function eligible(s: Scheduled, u: Uploaded, w: Windows = DEFAULT_WINDOWS): { ok: boolean; why?: string } {
  return eligibleIn(s, u, w);
}
function eligibleIn(s: Scheduled, u: Uploaded, w: Windows): { ok: boolean; why?: string } {
  if (!u.day) return { ok: true };
  if (s.created && gapDays(s.created, u.day) < -CREATION_SLACK_DAYS) return { ok: false, why: "published before this video was on the board" };
  if (s.air && gapDays(s.air, u.day) < -w.early) return { ok: false, why: `published more than ${w.early} days before its air date` };
  if (s.air && gapDays(s.air, u.day) > w.late) return { ok: false, why: `published more than ${w.late} days after its air date` };
  return { ok: true };
}

/**
 * Judge every scheduled video against the uploads, each upload used once.
 * `channelPostedOnDay` says whether the channel put anything up around the
 * day (so an unfitting upload makes a video ambiguous rather than missed).
 */
export function judgePublications(scheduled: Scheduled[], uploads: Uploaded[], opts: { others?: string[]; windows?: Windows } = {}): Judgement[] {
  const w = opts.windows ?? DEFAULT_WINDOWS;
  const eligible = (s: Scheduled, u: Uploaded) => eligibleIn(s, u, w);
  const out = new Map<number, Judgement>();
  const used = new Set<string>();
  const others = opts.others ?? [];
  const scoreOf = (s: Scheduled, u: Uploaded) => identityScore(s.title, u.title);
  /** Not yet tied to an upload (unjudged, or held as ambiguous). */
  const unresolved = (o: Scheduled) => !out.get(o.id)?.videoId;
  const gapOf = (s: Scheduled, u: Uploaded) => (s.air && u.day ? gapDays(s.air, u.day) : null);
  const cand = (s: Scheduled) =>
    uploads
      .filter((u) => !used.has(u.videoId))
      .map((u) => ({ u, score: scoreOf(s, u), dayGap: gapOf(s, u), elig: eligible(s, u) }))
      .sort((a, b) => b.score - a.score || Math.abs(a.dayGap ?? 0) - Math.abs(b.dayGap ?? 0));
  /** Uploads worth showing as evidence: a real title match, or one posted right around the day. */
  const worthShowing = (s: Scheduled) => {
    const all = cand(s);
    const titled = all.filter((c) => c.score >= CLEAR_TITLE);
    return titled.length ? titled : all.filter((c) => c.dayGap !== null && Math.abs(c.dayGap) <= PROBABLE_DAYS);
  };
  const record = (s: Scheduled, confidence: Confidence, u: Uploaded | null, score: number, dayGap: number | null, reasons: string[], considered = worthShowing(s)) => {
    out.set(s.id, {
      recordId: s.id, confidence, videoId: u?.videoId ?? null, score: Math.round(score * 100) / 100, dayGap, reasons,
      candidates: considered.slice(0, 4).map((c) => ({ videoId: c.u.videoId, title: c.u.title, score: Math.round(c.score * 100) / 100, dayGap: c.dayGap })),
    });
    if (u && (confidence === "verified" || confidence === "confirmed" || confidence === "probable")) used.add(u.videoId);
  };

  // 1. Explicit links — still only inside the window: a link pasted onto the wrong video, or to an old upload, isn't proof.
  for (const s of scheduled) {
    const linked = uploads.find((u) => s.linkedIds?.includes(u.videoId) && !used.has(u.videoId));
    if (!linked) continue;
    const e = eligible(s, linked);
    if (e.ok) record(s, "verified", linked, scoreOf(s, linked), gapOf(s, linked), ["the video's own link names this upload", "published inside its window"]);
    else record(s, "ambiguous", null, scoreOf(s, linked), gapOf(s, linked), [`its link names an upload that can't be it: ${e.why}`]);
  }
  // 2. The same title, eligible, unique both ways — best first.
  const strong = scheduled
    .filter((s) => !out.has(s.id))
    .flatMap((s) => uploads.map((u) => ({ s, u, score: scoreOf(s, u) })))
    .filter((p) => p.score >= SAME_TITLE && eligible(p.s, p.u).ok)
    .sort((a, b) => b.score - a.score);
  for (const p of strong) {
    if (out.has(p.s.id) || used.has(p.u.videoId)) continue;
    // A rival is another open video the upload fits nearly as well (within 0.1).
    const rivalsForUpload = scheduled.filter((o) => o.id !== p.s.id && unresolved(o) && scoreOf(o, p.u) >= Math.max(CLEAR_TITLE, p.score - 0.1) && eligible(o, p.u).ok);
    const rivalUploads = uploads.filter((v) => v.videoId !== p.u.videoId && !used.has(v.videoId) && scoreOf(p.s, v) >= SAME_TITLE && eligible(p.s, v).ok);
    const otherClaims = others.filter((t) => identityScore(t, p.u.title) >= SAME_TITLE);
    if (rivalsForUpload.length || rivalUploads.length || otherClaims.length) {
      record(p.s, "ambiguous", null, p.score, gapOf(p.s, p.u), [
        rivalsForUpload.length ? `another scheduled video fits this upload too (${rivalsForUpload.length})` : "",
        rivalUploads.length ? `${rivalUploads.length + 1} uploads fit this video` : "",
        otherClaims.length ? "another of the channel's videos has this title" : "",
      ].filter(Boolean));
      continue;
    }
    record(p.s, "confirmed", p.u, p.score, gapOf(p.s, p.u), ["the same title", "published inside its window, after it was on the board", "no other video or upload competes"]);
  }
  // 3. Clearly similar, close to the day, unique: probable.
  for (const s of scheduled.filter((x) => !out.has(x.id))) {
    const fits = cand(s).filter((c) => c.score >= CLEAR_TITLE && c.elig.ok && (c.dayGap === null || Math.abs(c.dayGap) <= PROBABLE_DAYS));
    if (fits.length === 1 && !scheduled.some((o) => o.id !== s.id && unresolved(o) && scoreOf(o, fits[0]!.u) >= CLEAR_TITLE)) {
      const f = fits[0]!;
      record(s, "probable", f.u, f.score, f.dayGap, ["a clearly similar title (retitled a little)", `within ${PROBABLE_DAYS} days of its air date`, "no other candidate"]);
    } else if (fits.length > 1) {
      record(s, "ambiguous", null, fits[0]!.score, fits[0]!.dayGap, [`${fits.length} similar uploads around its day`]);
    }
  }
  // 4. What's left: ambiguous if the channel posted something plausible, else unmatched.
  for (const s of scheduled.filter((x) => !out.has(x.id))) {
    const c = cand(s);
    const plausible = c.filter((x) => x.elig.ok && (x.dayGap === null || (x.dayGap >= -1 && x.dayGap <= PROBABLE_DAYS)) && !others.some((t) => identityScore(t, x.u.title) >= CLEAR_TITLE));
    const tooEarly = c.filter((x) => !x.elig.ok && x.score >= SAME_TITLE);
    if (plausible.length) {
      record(s, "ambiguous", null, plausible[0]!.score, plausible[0]!.dayGap, ["the channel posted around its day, but no title fits: retitled, or a different video?"], plausible);
    } else if (tooEarly.length) {
      record(s, "unmatched", null, tooEarly[0]!.score, tooEarly[0]!.dayGap, [`a same-titled upload exists but can't be this one: ${tooEarly[0]!.elig.why}`], tooEarly);
    } else {
      record(s, "unmatched", null, 0, null, ["nothing on the channel could be it"], []);
    }
  }
  return scheduled.map((s) => out.get(s.id)!);
}

/**
 * The daily check's answer in its older shape: posted (confirmed or
 * probable), missed (unmatched), and held for review (ambiguous).
 */
export function matchPosts(scheduled: Scheduled[], uploads: Uploaded[], opts: { others?: string[]; windows?: Windows; applyProbable?: boolean } = {}): { posted: Map<number, string>; missed: number[]; ambiguous: Judgement[]; judgements: Judgement[] } {
  const judgements = judgePublications(scheduled, uploads, opts);
  const posted = new Map<number, string>();
  for (const j of judgements) if (applies(j.confidence, opts.applyProbable) && j.videoId) posted.set(j.recordId, j.videoId);
  return {
    posted,
    missed: judgements.filter((j) => j.confidence === "unmatched").map((j) => j.recordId),
    // Held for a person: ambiguous, and probable unless the policy lets it clear work.
    ambiguous: judgements.filter((j) => j.confidence === "ambiguous" || (j.confidence === "probable" && !opts.applyProbable)),
    judgements,
  };
}

/** YouTube ids named in a record's links. */
export function linkedVideoIds(links: unknown): string[] {
  const out = new Set<string>();
  const list = Array.isArray(links) ? links : [];
  for (const l of list) {
    const url = typeof l === "string" ? l : typeof l === "object" && l ? String((l as { url?: unknown }).url ?? "") : "";
    const m = /(?:youtu\.be\/|youtube\.com\/(?:watch\?(?:.*&)?v=|shorts\/|live\/|embed\/))([A-Za-z0-9_-]{11})/.exec(url);
    if (m) out.add(m[1]!);
  }
  return [...out];
}
