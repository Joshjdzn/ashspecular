/**
 * Publication matches (migration 066): applying a match to a record, queueing
 * an unclear one for review, and undoing or deciding them — each in one
 * transaction with its audit event.
 */
import { audit } from "./audit.js";
import { inTransaction, pool, type Db } from "./pool.js";
import type { Judgement } from "../web/postcheck.js";

export type MatchSource = "daily-check" | "posted-after-all" | "manual" | "reupload" | "gone" | "legacy";

export interface PublicationMatch {
  id: number;
  recordId: number;
  videoId: string | null;
  channel: string | null;
  confidence: string;
  status: string;
  source: string;
  score: number | null;
  dayGap: number | null;
  evidence: { reasons?: string[]; candidates?: Judgement["candidates"] };
  createdAt: Date;
  decidedAt: Date | null;
  decidedBy: string | null;
  title?: string | null;
  code?: string | null;
  air?: string | null;
  uploadTitle?: string | null;
  uploadDay?: string | null;
}

interface RecordState {
  uploaded_at: Date | null;
  status: string;
  no_script_at: Date | null;
  paused_at: Date | null;
  posted_video_id: string | null;
}

async function stateOf(db: Db, recordId: number): Promise<RecordState | null> {
  const { rows } = await db.query("SELECT uploaded_at, status, no_script_at, paused_at, posted_video_id FROM records WHERE id = $1 FOR UPDATE", [recordId]);
  return (rows[0] as RecordState | undefined) ?? null;
}

/** Mark a record uploaded as `videoId`, remembering what it was, and record why. Returns the match id. */
export async function applyMatch(input: { recordId: number; videoId: string; channel: string | null; confidence: string; source: MatchSource; score?: number | null; dayGap?: number | null; reasons?: string[]; candidates?: Judgement["candidates"]; decidedBy?: string }, db?: Db): Promise<number> {
  const work = async (c: Db) => {
    const before = await stateOf(c, input.recordId);
    if (!before) throw new Error(`record ${input.recordId} not found`);
    await c.query(
      `UPDATE records SET uploaded_at = COALESCE(uploaded_at, now()), status = 'done', no_script_at = NULL, paused_at = NULL,
              posted_video_id = $2, updated_at = now() WHERE id = $1`,
      [input.recordId, input.videoId],
    );
    await c.query("DELETE FROM nudges WHERE record_id = $1", [input.recordId]);
    // A pending question about this video is answered by this.
    await c.query("UPDATE publication_matches SET status = 'superseded', decided_at = now() WHERE record_id = $1 AND status = 'review'", [input.recordId]);
    const { rows } = await c.query(
      `INSERT INTO publication_matches (record_id, video_id, channel, confidence, status, source, score, day_gap, evidence, previous, decided_at, decided_by)
       VALUES ($1, $2, $3, $4, 'applied', $5, $6, $7, $8, $9, now(), $10) RETURNING id`,
      [input.recordId, input.videoId, input.channel, input.confidence, input.source, input.score ?? null, input.dayGap ?? null,
        JSON.stringify({ reasons: input.reasons ?? [], candidates: input.candidates ?? [] }), JSON.stringify(before), input.decidedBy ?? null],
    );
    const id = Number(rows[0].id);
    await audit({ action: "publication.matched", entityType: "record", entityId: input.recordId, before: { uploaded: Boolean(before.uploaded_at), postedVideoId: before.posted_video_id, status: before.status }, after: { uploaded: true, postedVideoId: input.videoId, confidence: input.confidence, source: input.source, matchId: id } }, c);
    return id;
  };
  return db ? work(db) : inTransaction(work);
}

/** Queue an unclear case for the owner. Nothing about the record changes. Skipped if that pair was already said no to. */
export async function queueReview(j: Judgement, channel: string | null, source: MatchSource): Promise<number | null> {
  const videoId = j.videoId ?? j.candidates[0]?.videoId ?? null;
  const { rows: rejected } = await pool.query("SELECT 1 FROM publication_matches WHERE record_id = $1 AND coalesce(video_id, '') = coalesce($2, '') AND status = 'rejected'", [j.recordId, videoId]);
  if (rejected.length) return null;
  const { rows } = await pool.query(
    `INSERT INTO publication_matches (record_id, video_id, channel, confidence, status, source, score, day_gap, evidence)
     VALUES ($1, $2, $3, 'ambiguous', 'review', $4, $5, $6, $7)
     ON CONFLICT (record_id, coalesce(video_id, '')) WHERE status = 'review' DO UPDATE SET evidence = EXCLUDED.evidence, score = EXCLUDED.score
     RETURNING id`,
    [j.recordId, videoId, channel, source, j.score, j.dayGap, JSON.stringify({ reasons: j.reasons, candidates: j.candidates })],
  );
  return rows[0] ? Number(rows[0].id) : null;
}

/** Undo an applied match: the record goes back exactly as it was. */
export async function undoMatch(id: number, by: string, reason = "undone"): Promise<number | null> {
  return inTransaction(async (c) => {
    const { rows } = await c.query("SELECT record_id, video_id, previous FROM publication_matches WHERE id = $1 AND status = 'applied' FOR UPDATE", [id]);
    const m = rows[0];
    if (!m) return null;
    const prev = (m.previous ?? { uploaded_at: null, status: "open", no_script_at: null, paused_at: null, posted_video_id: null }) as RecordState;
    await c.query(
      `UPDATE records SET uploaded_at = $2, status = $3, no_script_at = $4, paused_at = $5, posted_video_id = $6, updated_at = now()
        WHERE id = $1 AND posted_video_id IS NOT DISTINCT FROM $7`,
      [m.record_id, prev.uploaded_at, prev.status, prev.no_script_at, prev.paused_at, prev.posted_video_id, m.video_id],
    );
    await c.query("UPDATE publication_matches SET status = 'undone', decided_at = now(), decided_by = $2 WHERE id = $1", [id, by]);
    await audit({ action: "publication.undone", entityType: "record", entityId: Number(m.record_id), before: { postedVideoId: m.video_id }, after: { postedVideoId: prev.posted_video_id, uploaded: Boolean(prev.uploaded_at) }, reason }, c);
    return Number(m.record_id);
  });
}

/** The owner says yes to a queued case: applied as a manual match. */
export async function confirmReview(id: number, by: string, videoId?: string): Promise<number | null> {
  const { rows } = await pool.query("SELECT record_id, video_id, channel, score, day_gap, evidence FROM publication_matches WHERE id = $1 AND status = 'review'", [id]);
  const m = rows[0];
  const vid = videoId ?? (m?.video_id as string | null);
  if (!m || !vid) return null;
  return inTransaction(async (c) => {
    await c.query("UPDATE publication_matches SET status = 'superseded', decided_at = now(), decided_by = $2 WHERE id = $1", [id, by]);
    return applyMatch({ recordId: Number(m.record_id), videoId: vid, channel: m.channel, confidence: "manual", source: "manual", score: m.score, dayGap: m.day_gap, reasons: ["confirmed by the owner"], decidedBy: by }, c);
  });
}

/** The owner says no: remembered, the record stays as it is. */
export async function rejectReview(id: number, by: string): Promise<boolean> {
  return inTransaction(async (c) => {
    const { rows } = await c.query("UPDATE publication_matches SET status = 'rejected', decided_at = now(), decided_by = $2 WHERE id = $1 AND status = 'review' RETURNING record_id, video_id", [id, by]);
    if (!rows[0]) return false;
    await audit({ action: "publication.rejected", entityType: "record", entityId: Number(rows[0].record_id), after: { videoId: rows[0].video_id } }, c);
    return true;
  });
}

const SELECT = `SELECT m.*, r.title, r.code, to_char(r.air_date, 'YYYY-MM-DD') AS air, u.title AS upload_title,
                       to_char(u.published_at AT TIME ZONE 'America/New_York', 'YYYY-MM-DD') AS upload_day
                  FROM publication_matches m JOIN records r ON r.id = m.record_id LEFT JOIN uploads u ON u.video_id = m.video_id`;

const toMatch = (r: Record<string, unknown>): PublicationMatch => ({
  id: Number(r.id), recordId: Number(r.record_id), videoId: (r.video_id as string | null) ?? null, channel: (r.channel as string | null) ?? null,
  confidence: String(r.confidence), status: String(r.status), source: String(r.source), score: r.score === null ? null : Number(r.score), dayGap: r.day_gap === null ? null : Number(r.day_gap),
  evidence: (r.evidence ?? {}) as PublicationMatch["evidence"], createdAt: r.created_at as Date, decidedAt: (r.decided_at as Date | null) ?? null, decidedBy: (r.decided_by as string | null) ?? null,
  title: (r.title as string | null) ?? null, code: (r.code as string | null) ?? null, air: (r.air as string | null) ?? null, uploadTitle: (r.upload_title as string | null) ?? null, uploadDay: (r.upload_day as string | null) ?? null,
});

export async function listReviewQueue(limit = 100): Promise<PublicationMatch[]> {
  const { rows } = await pool.query(`${SELECT} WHERE m.status = 'review' ORDER BY m.created_at DESC LIMIT $1`, [limit]);
  return rows.map(toMatch);
}

export async function listMatchHistory(opts: { before?: number; recordId?: number; limit?: number } = {}): Promise<PublicationMatch[]> {
  const args: unknown[] = [Math.max(1, Math.min(200, opts.limit ?? 50))];
  const where = ["m.status <> 'review'"];
  if (opts.before) where.push(`m.id < $${args.push(opts.before)}`);
  if (opts.recordId) where.push(`m.record_id = $${args.push(opts.recordId)}`);
  const { rows } = await pool.query(`${SELECT} WHERE ${where.join(" AND ")} ORDER BY m.id DESC LIMIT $1`, args);
  return rows.map(toMatch);
}

export async function reviewCount(): Promise<number> {
  const { rows } = await pool.query("SELECT count(*)::int AS n FROM publication_matches WHERE status = 'review'").catch(() => ({ rows: [{ n: 0 }] }));
  return Number(rows[0]?.n ?? 0);
}
