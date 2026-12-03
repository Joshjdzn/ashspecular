/**
 * Narration: each Stories channel's setting, each video's override and
 * narrator, the history of both, and the first set-up. See
 * narration/rules.ts for the rules, migration 057 for the tables.
 *
 * Nothing here edits a video's own record — its deadlines, status and time
 * stay exactly as they are. Who records its VO lives beside it.
 */
import { inTransaction, pool, type Db } from "./pool.js";
import { getRecord, openStoriesVideos, voOwnerSql, type StoredRecord } from "./records.js";
import { minutesSpent, runningTimer, stopTimer } from "./timers.js";
import { CHANNELS, type Channel } from "../catalog.js";
import {
  KEEP_PERSONAL, TO_DELEGATE, findPiece, isDoomVsViltrumites, planSetup, type NarrationMode, type Override, type SetupRow,
} from "../narration/rules.js";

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
export async function videoNarration(r: StoredRecord): Promise<{ channelMode: NarrationMode; override: Override | null; events: VoEvent[] }> {
  const [ch, a, events] = await Promise.all([
    r.channel ? pool.query("SELECT mode FROM channel_narration WHERE channel = $1", [r.channel]) : Promise.resolve({ rows: [] as Array<{ mode: string }> }),
    pool.query("SELECT override FROM vo_assignments WHERE record_id = $1", [r.id]),
    eventsFor(r.id),
  ]);
  const o = a.rows[0]?.override;
  return { channelMode: ch.rows[0]?.mode === "delegated" ? "delegated" : "personal", override: o === "personal" || o === "delegated" ? o : null, events };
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
     FROM (SELECT off_placed(r.id, r.vo_due) AS due, a.state, a.narrator_id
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
