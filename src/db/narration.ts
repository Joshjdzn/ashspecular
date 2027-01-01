/**
 * Narration: each Stories channel's setting, each video's override and
 * narrator, the history of both, and the first set-up. See
 * narration/rules.ts for the rules, migration 057 for the tables.
 *
 * Nothing here edits a video's own record — its deadlines, status and time
 * stay exactly as they are. Who records its VO lives beside it.
 */
import { voidEntry } from "./finvoid.js";
import { currentContext } from "../context.js";
import { inTransaction, pool, type Db } from "./pool.js";
import { getRecord, openStoriesVideos, setStatus, voOwnerSql, type StoredRecord } from "./records.js";
import { minutesSpent, runningTimer, stopTimer } from "./timers.js";
import { CHANNELS, type Channel } from "../catalog.js";
import {
  COMMENT_MAX, DEFAULT_COMMENT, KEEP_PERSONAL, TO_DELEGATE, VO_STATE_LABEL, autoNarratorFor, canAutoAssign, canStep, findPiece, isDoomVsViltrumites, planSetup,
  type NarrationMode, type NarratorStage, type Override, type SetupRow, type VoState, type VoStep,
} from "../narration/rules.js";
import { ORG_TZ, dateIn } from "../parse/derive.js";
import { computePay, type PayModelId, type PayParams } from "../finance/pay.js";
import { fmtMoney } from "../finance/money.js";
import { readMinutes } from "../web/work.js";

export interface ChannelNarration {
  channel: string;
  mode: NarrationMode;
  primaryId: number | null;
  backupId: number | null;
  activatedAt: Date | null;
}

/** Every channel's narration setting, by channel name. A channel with none is Personal. */
export async function listChannelNarration(): Promise<Map<string, ChannelNarration>> {
  const { rows } = await pool.query("SELECT channel, mode, primary_id, backup_id, activated_at FROM channel_narration");
  return new Map(
    rows.map((r) => [
      r.channel as string,
      {
        channel: r.channel, mode: r.mode === "delegated" ? "delegated" : "personal",
        primaryId: r.primary_id === null ? null : Number(r.primary_id), backupId: r.backup_id === null ? null : Number(r.backup_id),
        activatedAt: r.activated_at ?? null,
      },
    ]),
  );
}

/** One line in a video's narration history. */
async function logEvent(
  db: Db,
  recordId: number,
  e: { kind: string; from?: string | null; to?: string | null; narratorId?: number | null; note?: string },
): Promise<void> {
  await db.query("INSERT INTO vo_events (record_id, kind, from_state, to_state, narrator_id, note) VALUES ($1, $2, $3, $4, $5, $6)", [
    recordId, e.kind, e.from ?? null, e.to ?? null, e.narratorId ?? null, (e.note ?? "").slice(0, 500),
  ]);
}

export interface VoEvent {
  at: Date;
  kind: string;
  from: string | null;
  to: string | null;
  narrator: string | null;
  note: string;
}

/** A video's narration history, oldest first. */
export async function eventsFor(recordId: number): Promise<VoEvent[]> {
  const { rows } = await pool.query(
    `SELECT e.at, e.kind, e.from_state, e.to_state, p.name, e.note FROM vo_events e LEFT JOIN fin_people p ON p.id = e.narrator_id
      WHERE e.record_id = $1 ORDER BY e.at, e.id`,
    [recordId],
  );
  return rows.map((r) => ({ at: r.at, kind: r.kind, from: r.from_state, to: r.to_state, narrator: r.name ?? null, note: r.note }));
}

/** What a video's Narration panel shows: its channel's setting, its own override, its history. */
export async function videoNarration(r: StoredRecord): Promise<{
  channelMode: NarrationMode; override: Override | null; events: VoEvent[]; assignment: Assignment | null; narrators: Narrator[]; credit: { name: string; credit: string } | null; comment: string;
}> {
  const [ch, a, events, narrators, comment] = await Promise.all([
    r.channel ? pool.query("SELECT mode FROM channel_narration WHERE channel = $1", [r.channel]) : Promise.resolve({ rows: [] as Array<{ mode: string }> }),
    pool.query("SELECT * FROM vo_assignments WHERE record_id = $1", [r.id]),
    eventsFor(r.id),
    listNarrators(),
    getCommentTemplate(),
  ]);
  const o = a.rows[0]?.override;
  const assignment = a.rows[0] ? assignmentOf(a.rows[0]) : null;
  const who = assignment?.narratorId ? narrators.find((n) => n.id === assignment.narratorId) : null;
  return {
    channelMode: ch.rows[0]?.mode === "delegated" ? "delegated" : "personal", override: o === "personal" || o === "delegated" ? o : null, events,
    assignment, narrators, credit: who ? { name: who.name, credit: who.credit } : null, comment: comment.text,
  };
}

/** Whose each open video's VO is right now, by id: to see who a change moved. */
async function ownersOn(db: Db, channel: string): Promise<Map<number, string>> {
  const { rows } = await db.query(
    `SELECT id, ${voOwnerSql()} AS owner FROM records WHERE channel = $1 AND status = 'open' AND category = 'stories' AND batch_no IS NULL AND kind <> 'review'`,
    [channel],
  );
  return new Map(rows.map((r) => [Number(r.id), String(r.owner)]));
}

/** A running timer on a VO that's now a narrator's stops: it isn't Ash's to record any more (what was tracked stays). */
async function stopTimerOnNarratorVo(): Promise<boolean> {
  const running = await runningTimer();
  if (!running?.recordId) return false;
  const r = await getRecord(running.recordId);
  if (r?.voOwner !== "narrator") return false;
  await stopTimer();
  return true;
}

export interface ModeChange {
  /** Videos already started (time tracked) that stay Ash's though the channel is now delegated. */
  kept: Array<{ id: number; title: string; tracked: number }>;
  /** Open VOs that went to the narrators. */
  toNarrators: number;
  /** Open VOs that came back to Ash. */
  toAsh: number;
}

/**
 * Set a channel to Personal or Delegated. From then on its videos follow it,
 * unless one has its own override or a narrator already on it. Delegating
 * never takes a VO Ash has started (time tracked on it): that one stays hers,
 * and the change says so. Every video it moves gets a line in its history.
 */
export async function setChannelMode(channel: string, mode: NarrationMode): Promise<ModeChange> {
  const out: ModeChange = { kept: [], toNarrators: 0, toAsh: 0 };
  await inTransaction(async (db) => {
    const before = await ownersOn(db, channel);
    if (mode === "delegated") {
      const { rows } = await db.query(
        `SELECT r.id, COALESCE(r.title, r.code, '(untitled)') AS title FROM records r LEFT JOIN vo_assignments a ON a.record_id = r.id
          WHERE r.channel = $1 AND r.status = 'open' AND r.category = 'stories' AND r.batch_no IS NULL AND r.kind <> 'review'
            AND (a.record_id IS NULL OR (a.override IS NULL AND a.narrator_id IS NULL))`,
        [channel],
      );
      const tracked = await minutesSpent(rows.map((r) => Number(r.id)));
      for (const r of rows) {
        const id = Number(r.id);
        const min = tracked.get(id) ?? 0;
        if (min <= 0) continue;
        await db.query(
          `INSERT INTO vo_assignments (record_id, override) VALUES ($1, 'personal')
           ON CONFLICT (record_id) DO UPDATE SET override = 'personal', updated_at = now()`,
          [id],
        );
        await logEvent(db, id, { kind: "kept", to: "ash", note: `Started already (${Math.round(min)} min tracked) when ${channel} was delegated — stays yours` });
        out.kept.push({ id, title: r.title, tracked: min });
      }
    }
    await db.query(
      `INSERT INTO channel_narration (channel, mode) VALUES ($1, $2)
       ON CONFLICT (channel) DO UPDATE SET mode = $2, updated_at = now()`,
      [channel, mode],
    );
    const after = await ownersOn(db, channel);
    for (const [id, owner] of after) {
      const was = before.get(id);
      if (!was || was === owner) continue;
      if (owner === "narrator") out.toNarrators += 1;
      else out.toAsh += 1;
      await logEvent(db, id, { kind: "channel", from: was, to: owner, note: `${channel} set to ${mode === "delegated" ? "Delegated" : "Personal"}` });
    }
  });
  if (out.toNarrators) await stopTimerOnNarratorVo();
  return out;
}

/**
 * One video against its channel: Ash records it ('personal'), a narrator does
 * ('delegated'), or it follows its channel again (null). Its narrator, if it
 * has one, is kept for the history; the video itself isn't touched.
 */
export async function setOverride(recordId: number, override: Override | null): Promise<{ owner: string | null } | null> {
  const record = await getRecord(recordId);
  if (!record || record.voOwner == null) return null;
  const before = record.voOwner;
  await inTransaction(async (db) => {
    await db.query(
      `INSERT INTO vo_assignments (record_id, override) VALUES ($1, $2)
       ON CONFLICT (record_id) DO UPDATE SET override = $2, updated_at = now()`,
      [recordId, override],
    );
    await logEvent(db, recordId, {
      kind: "override", from: before, to: override ?? "channel",
      note: override === "personal" ? "You'll record it" : override === "delegated" ? "Given to the narrators" : "Follows its channel again",
    });
  });
  const after = await getRecord(recordId);
  if (after?.voOwner === "narrator") await stopTimerOnNarratorVo();
  return { owner: after?.voOwner ?? null };
}

// ── what needs Ash ──────────────────────────────────────────────────────────

/** Unassigned narrator VOs this close to their deadline need Ash: someone has to be found. */
export const UNASSIGNED_SOON_DAYS = 3;

export interface NarrationCounts {
  /** Submitted, waiting for Ash to listen and approve. */
  review: number;
  /** Past the VO deadline and not submitted yet. */
  late: number;
  /** Nobody on it, and due within UNASSIGNED_SOON_DAYS. */
  unassignedSoon: number;
  /** Nobody on it, at all. */
  unassigned: number;
  /** With a narrator: assigned, recording, or back for revisions. */
  inProgress: number;
}

/** What's open with the narrators, counted: for the sidebar, My Day's one line, and the page's tiles. */
export async function narrationCounts(): Promise<NarrationCounts> {
  const { rows } = await pool.query(
    `SELECT
       COUNT(*) FILTER (WHERE state = 'submitted') AS review,
       COUNT(*) FILTER (WHERE COALESCE(state, 'unassigned') NOT IN ('submitted', 'approved') AND due < now()) AS late,
       COUNT(*) FILTER (WHERE narrator_id IS NULL AND due >= now() AND due < now() + make_interval(days => $1)) AS soon,
       COUNT(*) FILTER (WHERE narrator_id IS NULL) AS unassigned,
       COUNT(*) FILTER (WHERE narrator_id IS NOT NULL AND state IN ('assigned', 'recording', 'revisions')) AS progress
     FROM (SELECT r.vo_due AS due, a.state, a.narrator_id
             FROM records r LEFT JOIN vo_assignments a ON a.record_id = r.id
            WHERE r.status = 'open' AND r.paused_at IS NULL AND ${voOwnerSql("r")} = 'narrator') x`,
    [UNASSIGNED_SOON_DAYS],
  );
  const r = rows[0] ?? {};
  return {
    review: Number(r.review ?? 0), late: Number(r.late ?? 0), unassignedSoon: Number(r.soon ?? 0),
    unassigned: Number(r.unassigned ?? 0), inProgress: Number(r.progress ?? 0),
  };
}

/** How many narration things need Ash herself: reviews, late VOs, and VOs nobody has with their deadline close. */
export const needsAsh = (c: NarrationCounts) => c.review + c.late + c.unassignedSoon;

// ── the first set-up ────────────────────────────────────────────────────────

export interface SetupDone {
  at: string;
  delegated: string[];
  personal: string[];
  /** The video kept as Ash's by name (Doctor Doom vs. the Viltrumites), if it was found. */
  exception: { id: number; title: string } | null;
  /** Started videos kept as Ash's. */
  kept: number;
  /** Started videos handed to the narrators anyway. */
  handedOff: number;
  /** Not started: went to the narrators. */
  toNarrators: number;
  /** Anything the set-up couldn't do, in words. */
  missing: string[];
  /** Its summary card was put away on the Narration page. */
  dismissed?: boolean;
}

export async function getSetup(): Promise<SetupDone | null> {
  const { rows } = await pool.query("SELECT value FROM app_settings WHERE key = 'narration_setup'");
  if (!rows[0]) return null;
  try {
    return JSON.parse(rows[0].value) as SetupDone;
  } catch {
    return null;
  }
}

/** The set-up's summary card, dismissed: the rows and history stay. */
export async function dismissSetup(): Promise<void> {
  await pool.query(
    `UPDATE app_settings SET value = jsonb_set(value::jsonb, '{dismissed}', 'true')::text, updated_at = now() WHERE key = 'narration_setup'`,
  );
}

export interface SetupPreview {
  personal: Channel[];
  delegate: Channel[];
  /** The channels that could be Specular Piece: one is it; none or several, the set-up asks. */
  piece: Channel[];
  /** Videos that look like Doctor Doom vs. the Viltrumites: one is it; none or several, the set-up asks. */
  doom: StoredRecord[];
  /** Every open VO on a channel it delegates, and what happens to it. */
  rows: SetupRow[];
  records: Map<number, StoredRecord>;
  /** Of those going to the narrators, how many have their VO due within a week. */
  dueThisWeek: number;
  /** Channels already set by hand (in Settings), which the set-up leaves as they are. */
  alreadySet: Map<string, NarrationMode>;
  done: SetupDone | null;
}

const byId = (ids: readonly string[]) => ids.map((id) => CHANNELS.find((c) => c.id === id)).filter((c): c is Channel => Boolean(c));

/**
 * What the set-up would do, changing nothing. `pieceId` and `doomId` are the
 * answers when there wasn't exactly one candidate.
 */
export async function previewSetup(choice: { pieceId?: string | null; doomId?: number | null } = {}, now = new Date()): Promise<SetupPreview> {
  const [videos, settings, done] = await Promise.all([openStoriesVideos(), listChannelNarration(), getSetup()]);
  const pieces = findPiece();
  const piece = choice.pieceId ? CHANNELS.filter((c) => c.id === choice.pieceId) : pieces.length === 1 ? pieces : [];
  const delegate = [...byId(TO_DELEGATE), ...piece.filter((c) => !TO_DELEGATE.includes(c.id as never) && !KEEP_PERSONAL.includes(c.id as never))];
  const personal = byId(KEEP_PERSONAL);
  // A channel set by hand already keeps its setting: the set-up only fills in the ones nobody has decided.
  const effective = new Set(delegate.filter((c) => (settings.get(c.name)?.mode ?? "delegated") === "delegated").map((c) => c.name));
  const doomAll = videos.filter((r) => isDoomVsViltrumites(r.title));
  const doom = choice.doomId ? doomAll.filter((r) => r.id === choice.doomId) : doomAll;
  const exception = new Set(doom.length === 1 ? [doom[0]!.id] : []);
  const [tracked, decided] = await Promise.all([minutesSpent(videos.map((r) => r.id)), decidedIds(videos.map((r) => r.id))]);
  const rows = planSetup(
    videos.map((r) => ({ id: r.id, title: r.title ?? r.code ?? "(untitled)", channel: r.channel ?? "", status: r.status, tracked: tracked.get(r.id) ?? 0, decided: decided.has(r.id) })),
    effective,
    exception,
  );
  const week = now.getTime() + 7 * 86_400_000;
  const records = new Map(videos.map((r) => [r.id, r]));
  return {
    personal, delegate, piece: pieces, doom: doomAll, rows, records,
    dueThisWeek: rows.filter((x) => x.action === "delegate" && (records.get(x.video.id)?.voDue?.getTime() ?? Infinity) < week).length,
    alreadySet: new Map([...settings].filter(([name]) => [...personal, ...delegate].some((c) => c.name === name)).map(([name, s]) => [name, s.mode])),
    done,
  };
}

/** Videos with an override or a narrator set by hand: the set-up leaves them alone. */
async function decidedIds(ids: number[]): Promise<Set<number>> {
  if (!ids.length) return new Set();
  const { rows } = await pool.query(
    "SELECT record_id FROM vo_assignments WHERE record_id = ANY($1::bigint[]) AND (override IS NOT NULL OR narrator_id IS NOT NULL)",
    [ids],
  );
  return new Set(rows.map((r) => Number(r.record_id)));
}

/**
 * Do the set-up: the three personal channels Personal and the rest Delegated
 * (any already set by hand stay as they are), Doctor Doom vs. the
 * Viltrumites kept as Ash's, and each started VO kept as hers unless it's in
 * `handOff`. Only adds rows — no video's record is changed — and every
 * video gets one line in its history saying what happened. Running it again
 * adds nothing that's there already.
 */
export async function applySetup(choice: { pieceId?: string | null; doomId?: number | null; handOff: Set<number> }): Promise<SetupDone> {
  const p = await previewSetup(choice);
  const missing: string[] = [];
  if (!p.delegate.some((c) => !TO_DELEGATE.includes(c.id as never))) {
    missing.push(p.piece.length > 1 ? "Specular Piece: more than one channel could be it, and none was picked" : "Specular Piece isn't on the board under any name: add it in Settings, then set it to Delegated there");
  }
  const doomRow = p.rows.find((r) => r.action === "exception");
  if (!doomRow) {
    const onPersonal = p.doom.length === 1 && !p.rows.some((r) => r.video.id === p.doom[0]!.id);
    if (!onPersonal) missing.push(p.doom.length > 1 ? "Doctor Doom vs. the Viltrumites: more than one video matched, and none was picked" : "Doctor Doom vs. the Viltrumites: no open video by that name was found");
  }
  let kept = 0;
  let handedOff = 0;
  let toNarrators = 0;
  await inTransaction(async (db) => {
    for (const c of p.personal) await db.query("INSERT INTO channel_narration (channel, mode) VALUES ($1, 'personal') ON CONFLICT (channel) DO NOTHING", [c.name]);
    for (const c of p.delegate) await db.query("INSERT INTO channel_narration (channel, mode) VALUES ($1, 'delegated') ON CONFLICT (channel) DO NOTHING", [c.name]);
    const { rows: logged } = await db.query("SELECT DISTINCT record_id FROM vo_events WHERE kind = 'setup'");
    const once = new Set(logged.map((r) => Number(r.record_id)));
    for (const row of p.rows) {
      const id = row.video.id;
      if (row.action === "decided" || once.has(id)) continue;
      const handOff = row.action === "started" && choice.handOff.has(id);
      if (row.action === "exception" || (row.action === "started" && !handOff)) {
        await db.query("INSERT INTO vo_assignments (record_id, override) VALUES ($1, 'personal') ON CONFLICT (record_id) DO NOTHING", [id]);
        await logEvent(db, id, { kind: "setup", to: "ash", note: row.action === "exception" ? "Kept as yours: half recorded already" : `Kept as yours: ${Math.round(row.video.tracked)} min tracked before delegation` });
        kept += row.action === "started" ? 1 : 0;
      } else {
        await logEvent(db, id, {
          kind: "setup", from: "ash", to: "narrator",
          note: handOff ? `Handed to the narrators though ${Math.round(row.video.tracked)} min were tracked on it` : "Went to the narrators: not started",
        });
        if (handOff) handedOff += 1;
        else toNarrators += 1;
      }
    }
    const done: SetupDone = {
      at: new Date().toISOString(),
      delegated: p.delegate.map((c) => c.name),
      personal: p.personal.map((c) => c.name),
      exception: doomRow ? { id: doomRow.video.id, title: doomRow.video.title } : p.doom.length === 1 ? { id: p.doom[0]!.id, title: p.doom[0]!.title ?? "" } : null,
      kept, handedOff, toNarrators, missing,
    };
    // The first set-up's summary is kept; running it again only adds what was missing.
    await db.query(
      `INSERT INTO app_settings (key, value) VALUES ('narration_setup', $1)
       ON CONFLICT (key) DO UPDATE SET value = CASE WHEN $2 THEN EXCLUDED.value ELSE app_settings.value END, updated_at = now()`,
      [JSON.stringify(done), !p.done],
    );
  });
  await stopTimerOnNarratorVo();
  return (await getSetup())!;
}

// ── narrators (Phase 2) ─────────────────────────────────────────────────────

/** A narrator: a person on Finance's People list (name, notes, active, pay) with what narration needs on top. */
export interface Narrator {
  id: number;
  name: string;
  /** Active in Finance's People. */
  active: boolean;
  stage: NarratorStage;
  contact: string;
  /** How they're credited in the pinned comment; empty: their name. */
  credit: string;
  turnaroundDays: number | null;
  availability: string;
  notes: string;
  /** Channels they're the primary or backup narrator for. */
  primaryOf: string[];
  backupOf: string[];
  /** Their VOs not approved yet, and approved ever. */
  open: number;
  approved: number;
}

export async function listNarrators(): Promise<Narrator[]> {
  const { rows } = await pool.query(
    `SELECT p.id, p.name, p.active, p.notes, n.stage, n.contact, n.credit, n.turnaround_days, n.availability,
       COALESCE((SELECT array_agg(channel ORDER BY channel) FROM channel_narration c WHERE c.primary_id = p.id), '{}') AS primary_of,
       COALESCE((SELECT array_agg(channel ORDER BY channel) FROM channel_narration c WHERE c.backup_id = p.id), '{}') AS backup_of,
       (SELECT count(*) FROM vo_assignments a JOIN records r ON r.id = a.record_id
         WHERE a.narrator_id = p.id AND a.state <> 'approved' AND r.status = 'open')::int AS open,
       (SELECT count(*) FROM vo_assignments a WHERE a.narrator_id = p.id AND a.state = 'approved')::int AS approved
     FROM narrator_profiles n JOIN fin_people p ON p.id = n.person_id
     ORDER BY NOT p.active, n.stage = 'inactive', p.name`,
  );
  return rows.map((r) => ({
    id: Number(r.id), name: r.name, active: Boolean(r.active), stage: r.stage as NarratorStage, contact: r.contact, credit: r.credit ?? "",
    turnaroundDays: r.turnaround_days === null ? null : Number(r.turnaround_days), availability: r.availability, notes: r.notes ?? "",
    primaryOf: r.primary_of ?? [], backupOf: r.backup_of ?? [], open: Number(r.open), approved: Number(r.approved),
  }));
}

/**
 * A narrator, from someone already on Finance's People list or a new person
 * added there (role Narrator). Returns their person id. One already a narrator stays as they are.
 */
export async function addNarrator(input: { personId?: number | null; name?: string }): Promise<number | null> {
  return inTransaction(async (db) => {
    let id = input.personId ?? null;
    if (id) {
      const { rows } = await db.query("SELECT id FROM fin_people WHERE id = $1", [id]);
      if (!rows[0]) return null;
    } else {
      const name = (input.name ?? "").trim().slice(0, 80);
      if (!name) return null;
      const { rows } = await db.query("INSERT INTO fin_people (name, role, notes, active) VALUES ($1, 'Narrator', '', true) RETURNING id", [name]);
      id = Number(rows[0].id);
    }
    await db.query("INSERT INTO narrator_profiles (person_id) VALUES ($1) ON CONFLICT (person_id) DO NOTHING", [id]);
    return id;
  });
}

export async function saveNarratorProfile(
  personId: number,
  p: { stage: NarratorStage; contact: string; credit: string; turnaroundDays: number | null; availability: string },
): Promise<void> {
  await pool.query(
    `UPDATE narrator_profiles SET stage = $2, contact = $3, credit = $4, turnaround_days = $5, availability = $6, updated_at = now() WHERE person_id = $1`,
    [personId, p.stage, p.contact.slice(0, 200), p.credit.slice(0, 120), p.turnaroundDays, p.availability.slice(0, 300)],
  );
  // A narrator who can't take VOs any more stops being given them; anything they have stays theirs.
  await autoAssign();
}

/** Each narrator's stage and whether they're active: what auto-assigning checks. */
async function narratorStates(db: Db = pool): Promise<Map<number, { stage: NarratorStage; active: boolean }>> {
  const { rows } = await db.query("SELECT n.person_id, n.stage, p.active FROM narrator_profiles n JOIN fin_people p ON p.id = n.person_id");
  return new Map(rows.map((r) => [Number(r.person_id), { stage: r.stage as NarratorStage, active: Boolean(r.active) }]));
}

/** A channel's primary and backup narrators. Changing the primary takes back its activation: a new narrator is confirmed afresh. */
/**
 * Take someone off the narrators, from the × in the Narrators list. Their
 * VOs not yet approved go back to needing a narrator (each with a line in its
 * history); a channel they were the narrator of has nobody and stops giving
 * out VOs by itself until a new one is activated; one they backed up loses its
 * backup. They stay on Finance's People list, and everything approved and
 * paid stays as it was. Null when they weren't a narrator.
 */
export async function removeNarrator(personId: number): Promise<{ name: string; reopened: number; channels: string[] } | null> {
  return inTransaction(async (db) => {
    const { rows: who } = await db.query("SELECT p.name FROM narrator_profiles n JOIN fin_people p ON p.id = n.person_id WHERE n.person_id = $1 FOR UPDATE OF n", [personId]);
    if (!who[0]) return null;
    const { rows: open } = await db.query(
      `SELECT a.record_id, a.state FROM vo_assignments a JOIN records r ON r.id = a.record_id
        WHERE a.narrator_id = $1 AND a.state <> 'approved' AND r.status = 'open' FOR UPDATE OF a`,
      [personId],
    );
    for (const o of open) {
      await db.query(
        `UPDATE vo_assignments SET narrator_id = NULL, state = 'unassigned', assigned_at = NULL, compensation_cents = NULL, trial = false, submission_url = NULL, updated_at = now() WHERE record_id = $1`,
        [o.record_id],
      );
      await logEvent(db, Number(o.record_id), { kind: "unassign", from: o.state, to: "unassigned", narratorId: personId, note: `${who[0].name} was removed as a narrator: it needs one again` });
    }
    const { rows: chans } = await db.query(
      `UPDATE channel_narration SET
         activated_at = CASE WHEN primary_id = $1 THEN NULL ELSE activated_at END,
         primary_id = CASE WHEN primary_id = $1 THEN NULL ELSE primary_id END,
         backup_id = CASE WHEN backup_id = $1 THEN NULL ELSE backup_id END,
         updated_at = now()
       WHERE primary_id = $1 OR backup_id = $1 RETURNING channel`,
      [personId],
    );
    await db.query("DELETE FROM narrator_profiles WHERE person_id = $1", [personId]);
    return { name: String(who[0].name), reopened: open.length, channels: chans.map((c) => String(c.channel)) };
  });
}

export async function setChannelNarrators(channel: string, primaryId: number | null, backupId: number | null): Promise<void> {
  const narrators = await narratorStates();
  const ok = (id: number | null) => (id && narrators.has(id) ? id : null);
  const primary = ok(primaryId);
  const backup = ok(backupId) === primary ? null : ok(backupId);
  await pool.query(
    `INSERT INTO channel_narration (channel, mode, primary_id, backup_id) VALUES ($1, 'delegated', $2, $3)
     ON CONFLICT (channel) DO UPDATE SET primary_id = $2, backup_id = $3,
       activated_at = CASE WHEN channel_narration.primary_id IS NOT DISTINCT FROM $2 THEN channel_narration.activated_at END, updated_at = now()`,
    [channel, primary, backup],
  );
}

/** A channel's narrator confirmed: from now on its new VOs go to them by themselves (see autoNarratorFor). */
export async function activateChannel(channel: string, on: boolean): Promise<{ ok: boolean; why?: string }> {
  const [settings, narrators] = await Promise.all([listChannelNarration(), narratorStates()]);
  const ch = settings.get(channel);
  if (on) {
    if (ch?.mode !== "delegated") return { ok: false, why: `${channel} isn't delegated.` };
    if (!ch.primaryId) return { ok: false, why: `Pick ${channel}'s narrator first.` };
    if (!canAutoAssign(narrators.get(ch.primaryId))) return { ok: false, why: "Its narrator isn't confirmed yet: set their stage to Active narrator, and make sure they're active in Finance." };
  }
  await pool.query("UPDATE channel_narration SET activated_at = CASE WHEN $2 THEN COALESCE(activated_at, now()) END, updated_at = now() WHERE channel = $1", [channel, on]);
  if (on) await autoAssign();
  return { ok: true };
}

// ── a narrator's VO, step by step ───────────────────────────────────────────

export interface Assignment {
  recordId: number;
  narratorId: number | null;
  state: VoState;
  trial: boolean;
  scriptOkAt: Date | null;
  assignedAt: Date | null;
  submittedAt: Date | null;
  approvedAt: Date | null;
  submissionUrl: string | null;
  compensationCents: number | null;
  revisionNotes: string;
  expenseId: number | null;
  commentPinnedAt: Date | null;
}

const assignmentOf = (r: Record<string, unknown>): Assignment => ({
  recordId: Number(r.record_id), narratorId: r.narrator_id === null ? null : Number(r.narrator_id), state: r.state as VoState, trial: Boolean(r.trial),
  scriptOkAt: (r.script_ok_at as Date) ?? null, assignedAt: (r.assigned_at as Date) ?? null, submittedAt: (r.submitted_at as Date) ?? null,
  approvedAt: (r.approved_at as Date) ?? null, submissionUrl: (r.submission_url as string) ?? null,
  compensationCents: r.compensation_cents === null || r.compensation_cents === undefined ? null : Number(r.compensation_cents),
  revisionNotes: (r.revision_notes as string) ?? "", expenseId: r.expense_id === null || r.expense_id === undefined ? null : Number(r.expense_id),
  commentPinnedAt: (r.comment_pinned_at as Date) ?? null,
});

export async function getAssignment(recordId: number, db: Db = pool): Promise<Assignment | null> {
  const { rows } = await db.query("SELECT * FROM vo_assignments WHERE record_id = $1", [recordId]);
  return rows[0] ? assignmentOf(rows[0]) : null;
}

/** Every assignment on these videos, by id. */
export async function assignmentsFor(ids: number[]): Promise<Map<number, Assignment>> {
  if (!ids.length) return new Map();
  const { rows } = await pool.query("SELECT * FROM vo_assignments WHERE record_id = ANY($1::bigint[])", [ids]);
  return new Map(rows.map((r) => [Number(r.record_id), assignmentOf(r)]));
}

/**
 * What a VO pays the narrator, worked out from their pay model in force
 * today (Finance → People): per video, or per minute of its script read
 * aloud. Null when the model can't say (Manual, none set): it's entered by
 * hand when the VO is approved.
 */
async function payFor(narratorId: number, r: StoredRecord, today: string): Promise<{ cents: number | null; explain: string; model: unknown }> {
  const { rows } = await pool.query(
    `SELECT model, params, to_char(effective_from, 'YYYY-MM-DD') AS effective_from FROM fin_pay_models
      WHERE person_id = $1 AND effective_from <= $2::date ORDER BY effective_from DESC, id DESC LIMIT 1`,
    [narratorId, today],
  );
  const m = rows[0] ? { model: rows[0].model as PayModelId, params: rows[0].params as PayParams, effectiveFrom: rows[0].effective_from as string } : null;
  const earned = computePay(m, { videos: 1, minutes: readMinutes(r.wordCount) });
  return { cents: earned.cents, explain: earned.explain, model: m ? { ...m, explain: earned.explain } : null };
}

type StepResult = { ok: true; note?: string } | { ok: false; why: string };

/** A step on a narrator's VO, checked against its state, in one transaction with a line in its history. */
async function step(
  recordId: number,
  s: VoStep,
  run: (db: Db, a: Assignment | null, r: StoredRecord) => Promise<{ to?: VoState; narratorId?: number | null; note: string } | { error: string }>,
): Promise<StepResult> {
  const r = await getRecord(recordId);
  if (!r || r.voOwner !== "narrator") return { ok: false, why: "That isn't a narrator's VO." };
  let out: StepResult = { ok: true };
  await inTransaction(async (db) => {
    // Locked, so two clicks can't both pay: the second waits and finds it approved.
    await db.query("INSERT INTO vo_assignments (record_id) VALUES ($1) ON CONFLICT DO NOTHING", [recordId]);
    const { rows } = await db.query("SELECT * FROM vo_assignments WHERE record_id = $1 FOR UPDATE", [recordId]);
    const a = assignmentOf(rows[0]);
    if (!canStep(a.state, s)) {
      out = { ok: false, why: `It's ${VO_STATE_LABEL[a.state].toLowerCase()}, so that can't be done now.` };
      return;
    }
    const res = await run(db, a, r);
    if ("error" in res) {
      out = { ok: false, why: res.error };
      return;
    }
    if (res.to) await db.query("UPDATE vo_assignments SET state = $2, updated_at = now() WHERE record_id = $1", [recordId, res.to]);
    await logEvent(db, recordId, { kind: s, from: a.state, to: res.to ?? a.state, narratorId: res.narratorId ?? a.narratorId, note: res.note });
    out = { ok: true, note: res.note };
  });
  return out;
}

/**
 * Give a narrator's VO to a narrator (or take it back: null). Its pay is
 * fixed now, from their pay model today; a later rate change leaves it alone.
 * A trial is paid like any other, but approving it never makes them a
 * channel's own.
 */
export async function assignVo(recordId: number, narratorId: number | null, opts: { trial?: boolean; auto?: boolean } = {}): Promise<StepResult> {
  if (narratorId === null) {
    return step(recordId, "unassign", async (db) => {
      await db.query(
        `UPDATE vo_assignments SET narrator_id = NULL, assigned_at = NULL, compensation_cents = NULL, trial = false, submission_url = NULL WHERE record_id = $1`,
        [recordId],
      );
      return { to: "unassigned", narratorId: null, note: "Taken back: nobody has it now" };
    });
  }
  const narrators = await narratorStates();
  if (!narrators.has(narratorId)) return { ok: false, why: "That person isn't a narrator." };
  const r = await getRecord(recordId);
  if (!r) return { ok: false, why: "That video isn't on the board." };
  const pay = await payFor(narratorId, r, dateIn(ORG_TZ));
  const { rows: who } = await pool.query("SELECT name FROM fin_people WHERE id = $1", [narratorId]);
  return step(recordId, "assign", async (db, a) => {
    if (a?.narratorId === narratorId && a.state !== "unassigned") return { error: `${who[0]?.name ?? "They"} already ${a.state === "revisions" ? "have it, for revisions" : "have it"}.` };
    await db.query(
      `UPDATE vo_assignments SET narrator_id = $2, assigned_at = now(), compensation_cents = $3, trial = $4, submission_url = NULL WHERE record_id = $1`,
      [recordId, narratorId, pay.cents, Boolean(opts.trial)],
    );
    return {
      to: a?.scriptOkAt ? "recording" : "assigned", narratorId,
      note: `${opts.auto ? "Given by itself" : "Given"} to ${who[0]?.name ?? "a narrator"}${opts.trial ? " as a paid trial" : ""}${pay.cents !== null ? ` · pays ${fmtMoney(pay.cents)} (${pay.explain})` : " · pay set when it's approved"}`,
    };
  });
}

/** The script approved for recording (or not after all): the narrator can record once it is. */
export async function approveScript(recordId: number, on: boolean): Promise<StepResult> {
  if (!on) {
    return step(recordId, "unscript", async (db) => {
      await db.query("UPDATE vo_assignments SET script_ok_at = NULL WHERE record_id = $1", [recordId]);
      return { to: "assigned", note: "Script approval taken back" };
    });
  }
  return step(recordId, "script", async (db) => {
    await db.query("UPDATE vo_assignments SET script_ok_at = now() WHERE record_id = $1", [recordId]);
    return { to: "recording", note: "Script approved for recording" };
  });
}

/** The narrator's recording in, for review: a link to it. */
export async function submitVo(recordId: number, url: string | null): Promise<StepResult> {
  return step(recordId, "submit", async (db, a) => {
    if (!a?.narratorId) return { error: "Give it to a narrator first." };
    await db.query("UPDATE vo_assignments SET submitted_at = now(), submission_url = $2 WHERE record_id = $1", [recordId, url]);
    return { to: "submitted", note: a.state === "revisions" ? "Resubmitted after revisions" : "Submitted for review" };
  });
}

/** Back to the narrator with what to change. */
export async function requestRevisions(recordId: number, notes: string): Promise<StepResult> {
  return step(recordId, "revisions", async (db) => {
    await db.query("UPDATE vo_assignments SET revision_notes = $2 WHERE record_id = $1", [recordId, notes.slice(0, 2000)]);
    return { to: "revisions", note: `Revisions requested${notes ? `: ${notes.slice(0, 300)}` : ""}` };
  });
}

/**
 * Approve a submitted VO: the video's VO is done, and the narrator's pay is
 * logged as one contractor expense on the video. Approving again after an
 * undo reuses that expense, so a VO is never paid twice. `amountCents`
 * overrides the pay fixed when it was assigned (and is needed when none was).
 */
export async function approveVo(recordId: number, amountCents: number | null): Promise<StepResult> {
  const today = dateIn(ORG_TZ);
  const res = await step(recordId, "approve", async (db, a, r) => {
    if (!a?.narratorId) return { error: "Nobody has it: give it to a narrator first." };
    const pay = amountCents ?? a.compensationCents;
    if (pay === null) return { error: "Enter what it pays: their pay model can't work it out." };
    const { rows: people } = await db.query("SELECT name FROM fin_people WHERE id = $1", [a.narratorId]);
    const name = people[0]?.name ?? "Narrator";
    let expenseId = a.expenseId;
    if (expenseId) {
      const { rows } = await db.query("SELECT status FROM fin_expenses WHERE id = $1", [expenseId]);
      if (!rows[0]) expenseId = null;
      // Still owed: a new amount is the amount; one already paid stays as it was.
      else if (rows[0].status === "unpaid") await db.query("UPDATE fin_expenses SET amount_cents = $2, updated_at = now() WHERE id = $1", [expenseId, pay]);
    }
    if (!expenseId) {
      const snap = await payFor(a.narratorId, r, today);
      const { rows: co } = await db.query("SELECT company_id FROM fin_channel_companies WHERE channel = $1", [r.channel]);
      const { rows } = await db.query(
        `INSERT INTO fin_expenses (amount_cents, date, payee, person_id, type, company_id, record_id, status, units_videos, units_minutes, calculated_cents, pay_snapshot, notes)
         VALUES ($1, $2::date, $3, $4, 'contractor', $5, $6, 'unpaid', 1, $7, $8, $9, $10) RETURNING id`,
        [pay, today, name, a.narratorId, co[0]?.company_id ?? null, recordId, readMinutes(r.wordCount), a.compensationCents, snap.model ? JSON.stringify(snap.model) : null,
          `VO: ${(r.title ?? r.code ?? "").slice(0, 200)}${a.trial ? " (paid trial)" : ""}`],
      );
      expenseId = Number(rows[0].id);
      if (r.channel) await db.query("INSERT INTO fin_expense_splits (expense_id, channel, weight) VALUES ($1, $2, 1) ON CONFLICT DO NOTHING", [expenseId, r.channel]);
    }
    await db.query("UPDATE vo_assignments SET approved_at = now(), expense_id = $2, compensation_cents = $3 WHERE record_id = $1", [recordId, expenseId, pay]);
    return { to: "approved", note: `Approved · ${fmtMoney(pay)} to ${name}${a.expenseId === expenseId && a.expenseId ? " (the same expense as before)" : ""}` };
  });
  // The VO is recorded: the video's VO work is done, as ✓ does for one of Ash's.
  if (res.ok) await setStatus(recordId, "done");
  return res;
}

/**
 * Take an approval back: the VO is submitted again, the video open. Its
 * expense goes if it's still owed; one already paid stays (money left) and
 * is the one used if it's approved again.
 */
export async function unapproveVo(recordId: number): Promise<StepResult> {
  const r = await getRecord(recordId);
  if (r?.status === "done") await setStatus(recordId, "open");
  const res = await step(recordId, "unapprove", async (db, a) => {
    let note = "Approval undone";
    if (a?.expenseId) {
      const { rows } = await db.query("SELECT status FROM fin_expenses WHERE id = $1", [a.expenseId]);
      if (rows[0]?.status === "unpaid") {
        await db.query("UPDATE vo_assignments SET expense_id = NULL WHERE record_id = $1", [recordId]);
        await voidEntry("expense", a.expenseId, currentContext().actor.label || "board", "VO approval undone", db);
        note += " · its unpaid expense voided (restorable)";
      } else if (rows[0]) note += " · its expense was already paid, so it stays";
    }
    await db.query("UPDATE vo_assignments SET approved_at = NULL WHERE record_id = $1", [recordId]);
    return { to: "submitted", note };
  });
  if (!res.ok && r?.status === "done") await setStatus(recordId, "done");
  return res;
}

/**
 * A submitted (or in revisions) or approved VO, put down to another narrator
 * after the fact (the wrong one was credited, or someone else really recorded
 * it). It stays where it is, its submission with it. Before approval it just
 * carries the new narrator's pay. Approved, its expense: one still owed moves
 * to the new narrator at their pay (or the same amount, when their pay model
 * can't work it out); one already paid stays with whoever was paid (money
 * left) and the new narrator gets a new expense, owed. The pinned comment, if
 * it was up with the old credit, goes back on the checklist to post again.
 */
export async function changeNarrator(recordId: number, narratorId: number): Promise<StepResult> {
  const narrators = await narratorStates();
  if (!narrators.has(narratorId)) return { ok: false, why: "That person isn't a narrator." };
  const r = await getRecord(recordId);
  if (!r) return { ok: false, why: "That video isn't on the board." };
  const today = dateIn(ORG_TZ);
  const pay = await payFor(narratorId, r, today);
  return step(recordId, "reassign", async (db, a) => {
    if (!a?.narratorId) return { error: "Nobody has it to change from." };
    if (a.narratorId === narratorId) return { error: "They already have it." };
    const { rows: names } = await db.query("SELECT id, name FROM fin_people WHERE id = ANY($1::bigint[])", [[a.narratorId, narratorId]]);
    const nameOf = (id: number) => String(names.find((p) => Number(p.id) === id)?.name ?? "a narrator");
    const amount = pay.cents ?? a.compensationCents;
    if (a.state !== "approved") {
      // Not approved yet: no money has moved. It's theirs now, at their pay (set at approval when their model can't say).
      await db.query("UPDATE vo_assignments SET narrator_id = $2, compensation_cents = $3, trial = false, updated_at = now() WHERE record_id = $1", [recordId, narratorId, amount]);
      return { to: a.state, narratorId, note: `Narrator changed from ${nameOf(a.narratorId)} to ${nameOf(narratorId)}${amount !== null ? ` · pays ${fmtMoney(amount)}` : " · pay set when it's approved"}` };
    }
    if (amount === null) return { error: `${nameOf(narratorId)}'s pay model can't work out what it pays: set it in Finance first.` };
    let expenseId = a.expenseId;
    let money = "";
    const { rows: ex } = expenseId ? await db.query("SELECT status FROM fin_expenses WHERE id = $1 FOR UPDATE", [expenseId]) : { rows: [] };
    if (ex[0]?.status === "unpaid") {
      await db.query(
        `UPDATE fin_expenses SET payee = $2, person_id = $3, amount_cents = $4, calculated_cents = $5, pay_snapshot = $6, updated_at = now() WHERE id = $1`,
        [expenseId, nameOf(narratorId), narratorId, amount, pay.cents, pay.model ? JSON.stringify(pay.model) : null],
      );
      money = ` · its unpaid expense moved to them: ${fmtMoney(amount)}`;
    } else {
      // Paid already (or gone): that stays as it was; what the new narrator is owed is a new expense.
      const { rows: co } = await db.query("SELECT company_id FROM fin_channel_companies WHERE channel = $1", [r.channel]);
      const { rows } = await db.query(
        `INSERT INTO fin_expenses (amount_cents, date, payee, person_id, type, company_id, record_id, status, units_videos, units_minutes, calculated_cents, pay_snapshot, notes)
         VALUES ($1, $2::date, $3, $4, 'contractor', $5, $6, 'unpaid', 1, $7, $8, $9, $10) RETURNING id`,
        [amount, today, nameOf(narratorId), narratorId, co[0]?.company_id ?? null, recordId, readMinutes(r.wordCount), pay.cents, pay.model ? JSON.stringify(pay.model) : null,
          `VO: ${(r.title ?? r.code ?? "").slice(0, 200)} (narrator changed from ${nameOf(a.narratorId)})`],
      );
      if (r.channel) await db.query("INSERT INTO fin_expense_splits (expense_id, channel, weight) VALUES ($1, $2, 1) ON CONFLICT DO NOTHING", [rows[0].id, r.channel]);
      money = ex[0] ? ` · ${nameOf(a.narratorId)} was already paid, so that stays; ${nameOf(narratorId)} is owed ${fmtMoney(amount)}` : ` · ${nameOf(narratorId)} is owed ${fmtMoney(amount)}`;
      expenseId = Number(rows[0].id);
    }
    await db.query(
      "UPDATE vo_assignments SET narrator_id = $2, compensation_cents = $3, expense_id = $4, trial = false, comment_pinned_at = NULL, updated_at = now() WHERE record_id = $1",
      [recordId, narratorId, amount, expenseId],
    );
    return { to: "approved", narratorId, note: `Narrator changed from ${nameOf(a.narratorId)} to ${nameOf(narratorId)}${money}${a.commentPinnedAt ? " · post the pinned comment again with their credit" : ""}` };
  });
}

/** The narrator credit comment posted and pinned on the uploaded video (or not after all). */
export async function setCommentPinned(recordId: number, on: boolean): Promise<void> {
  await inTransaction(async (db) => {
    await db.query("UPDATE vo_assignments SET comment_pinned_at = CASE WHEN $2 THEN COALESCE(comment_pinned_at, now()) END, updated_at = now() WHERE record_id = $1", [recordId, on]);
    await logEvent(db, recordId, { kind: "comment", note: on ? "Credit comment posted and pinned" : "Credit comment unmarked" });
  });
}

/**
 * Give every waiting VO on an activated channel to its narrator (see
 * autoNarratorFor): run when a channel is activated, a narrator's stage
 * changes, and on a schedule for new videos. Returns how many it gave.
 */
export async function autoAssign(): Promise<number> {
  const [settings, narrators] = await Promise.all([listChannelNarration(), narratorStates()]);
  let given = 0;
  for (const ch of settings.values()) {
    const to = autoNarratorFor(ch, narrators);
    if (!to) continue;
    const { rows } = await pool.query(
      `SELECT r.id FROM records r LEFT JOIN vo_assignments a ON a.record_id = r.id
        WHERE r.channel = $1 AND r.status = 'open' AND r.paused_at IS NULL AND ${voOwnerSql("r")} = 'narrator'
          AND a.narrator_id IS NULL AND COALESCE(a.state, 'unassigned') = 'unassigned'`,
      [ch.channel],
    );
    for (const r of rows) if ((await assignVo(Number(r.id), to, { auto: true })).ok) given += 1;
  }
  return given;
}

// ── what the pages list ─────────────────────────────────────────────────────

/** Narrators' VOs submitted and waiting for Ash, oldest first: My Day's "To review". */
export async function toReview(): Promise<Array<{ record: StoredRecord; a: Assignment }>> {
  const { rows } = await pool.query("SELECT record_id FROM vo_assignments WHERE state = 'submitted' ORDER BY submitted_at NULLS LAST");
  const out: Array<{ record: StoredRecord; a: Assignment }> = [];
  for (const row of rows) {
    const record = await getRecord(Number(row.record_id));
    const a = await getAssignment(Number(row.record_id));
    if (record && a && record.status === "open" && record.voOwner === "narrator") out.push({ record, a });
  }
  return out;
}

/** Approved narrators' VOs whose video is up (or its air day has come) with the credit comment not pinned yet. */
export async function commentsToPin(today: string): Promise<Array<{ record: StoredRecord; narrator: string; credit: string }>> {
  const { rows } = await pool.query(
    `SELECT a.record_id, p.name, COALESCE(n.credit, '') AS credit FROM vo_assignments a
       JOIN records r ON r.id = a.record_id JOIN fin_people p ON p.id = a.narrator_id LEFT JOIN narrator_profiles n ON n.person_id = a.narrator_id
      WHERE a.state = 'approved' AND a.comment_pinned_at IS NULL AND r.status <> 'removed'
        AND (r.uploaded_at IS NOT NULL OR (r.air_date IS NOT NULL AND r.air_date <= $1::date))
      ORDER BY r.air_date NULLS LAST`,
    [today],
  );
  const out: Array<{ record: StoredRecord; narrator: string; credit: string }> = [];
  for (const row of rows) {
    const record = await getRecord(Number(row.record_id));
    if (record) out.push({ record, narrator: row.name, credit: row.credit });
  }
  return out;
}

// ── the pinned comment's wording ────────────────────────────────────────────

/** The pinned comment's template for every narrated video (DEFAULT_COMMENT until one is saved). */
export async function getCommentTemplate(): Promise<{ text: string; saved: boolean }> {
  const { rows } = await pool.query("SELECT value FROM app_settings WHERE key = 'narration_comment'");
  const v = rows[0]?.value ? String(rows[0].value) : "";
  return v.trim() ? { text: v, saved: true } : { text: DEFAULT_COMMENT, saved: false };
}

/** Save it (empty: back to the studio's original). */
export async function saveCommentTemplate(text: string): Promise<void> {
  const clean = text.replace(/\r\n/g, "\n").trim().slice(0, COMMENT_MAX);
  if (!clean) {
    await pool.query("DELETE FROM app_settings WHERE key = 'narration_comment'");
    return;
  }
  await pool.query(
    `INSERT INTO app_settings (key, value, secret, updated_at) VALUES ('narration_comment', $1, false, now())
     ON CONFLICT (key) DO UPDATE SET value = $1, updated_at = now()`,
    [clean],
  );
}
