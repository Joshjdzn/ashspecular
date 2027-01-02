/**
 * Voice Intelligence storage (migration 099). A recording belongs to the
 * account that made it; only that account and the owner can open it.
 */
import { pool, inTransaction } from "./pool.js";
import type { Proposal } from "../voice/analysis.js";

export interface Recording {
  id: number;
  accountId: number | null;
  author: string;
  mode: "update" | "meeting" | "recap";
  contextPath: string | null;
  contextKind: string | null;
  contextRef: string | null;
  contextLabel: string | null;
  durationMs: number;
  transcript: string;
  transcriptSource: string;
  othersConsented: boolean;
  status: "new" | "analysing" | "analysed" | "failed";
  summary: string;
  analysis: Record<string, unknown>;
  analysisError: string | null;
  analysedAt: Date | null;
  hasAudio: boolean;
  audioType: string | null;
  audioBytes: number | null;
  createdAt: Date;
}

export interface StoredProposal extends Proposal {
  id: number;
  recordingId: number;
  status: "proposed" | "approved" | "dismissed" | "undone";
  outcome: string | null;
  targetKind: string | null;
  targetId: string | null;
  undo: Record<string, unknown> | null;
  decidedBy: string | null;
  decidedAt: Date | null;
}

const COLS = "id, account_id, author, mode, context_path, context_kind, context_ref, context_label, duration_ms, transcript, transcript_source, others_consented, status, summary, analysis, analysis_error, analysed_at, audio_sealed IS NOT NULL AS has_audio, audio_type, audio_bytes, created_at";

const toRecording = (r: Record<string, unknown>): Recording => ({
  id: Number(r.id), accountId: r.account_id === null ? null : Number(r.account_id), author: String(r.author), mode: r.mode as Recording["mode"],
  contextPath: (r.context_path as string) ?? null, contextKind: (r.context_kind as string) ?? null, contextRef: (r.context_ref as string) ?? null, contextLabel: (r.context_label as string) ?? null,
  durationMs: Number(r.duration_ms), transcript: String(r.transcript), transcriptSource: String(r.transcript_source), othersConsented: Boolean(r.others_consented),
  status: r.status as Recording["status"], summary: String(r.summary), analysis: (r.analysis as Record<string, unknown>) ?? {}, analysisError: (r.analysis_error as string) ?? null,
  analysedAt: (r.analysed_at as Date) ?? null, hasAudio: Boolean(r.has_audio), audioType: (r.audio_type as string) ?? null, audioBytes: r.audio_bytes === null ? null : Number(r.audio_bytes), createdAt: r.created_at as Date,
});

const toProposal = (r: Record<string, unknown>): StoredProposal => ({
  id: Number(r.id), recordingId: Number(r.recording_id), kind: r.kind as Proposal["kind"], certainty: r.certainty as Proposal["certainty"], department: String(r.department), risk: r.risk as Proposal["risk"],
  title: String(r.title), detail: String(r.detail), people: (r.people as string[]) ?? [], channel: (r.channel as string) ?? null, recordId: r.record_id === null ? null : Number(r.record_id),
  duplicateOf: (r.duplicate_of as string) ?? null, due: r.due ? (r.due instanceof Date ? r.due.toISOString().slice(0, 10) : String(r.due).slice(0, 10)) : null, ambiguity: (r.ambiguity as string) ?? null,
  status: r.status as StoredProposal["status"], outcome: (r.outcome as string) ?? null, targetKind: (r.target_kind as string) ?? null, targetId: (r.target_id as string) ?? null,
  undo: (r.undo as Record<string, unknown>) ?? null, decidedBy: (r.decided_by as string) ?? null, decidedAt: (r.decided_at as Date) ?? null,
});

export async function createRecording(r: {
  accountId: number | null; author: string; mode: Recording["mode"]; contextPath: string | null; contextKind: string | null; contextRef: string | null; contextLabel: string | null;
  durationMs: number; transcript: string; transcriptSource: string; othersConsented: boolean; audio: { sealed: string; type: string; bytes: number } | null;
}): Promise<number> {
  const { rows } = await pool.query(
    `INSERT INTO voice_recordings (account_id, author, mode, context_path, context_kind, context_ref, context_label, duration_ms, transcript, transcript_source, others_consented, audio_sealed, audio_type, audio_bytes)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14) RETURNING id`,
    [r.accountId, r.author, r.mode, r.contextPath, r.contextKind, r.contextRef, r.contextLabel, r.durationMs, r.transcript, r.transcriptSource, r.othersConsented, r.audio?.sealed ?? null, r.audio?.type ?? null, r.audio?.bytes ?? null],
  );
  return Number(rows[0].id);
}

export async function getRecording(id: number): Promise<{ recording: Recording; proposals: StoredProposal[] } | null> {
  const { rows } = await pool.query(`SELECT ${COLS} FROM voice_recordings WHERE id = $1`, [id]);
  if (!rows[0]) return null;
  const props = await pool.query("SELECT * FROM voice_proposals WHERE recording_id = $1 ORDER BY position, id", [id]);
  return { recording: toRecording(rows[0]), proposals: props.rows.map(toProposal) };
}

export async function getProposal(id: number): Promise<StoredProposal | null> {
  const { rows } = await pool.query("SELECT * FROM voice_proposals WHERE id = $1", [id]);
  return rows[0] ? toProposal(rows[0]) : null;
}

/** Recordings this account may open (all of them for the owner), newest first; `q` searches transcripts and summaries. */
export async function listRecordings(opts: { accountId: number | null; owner: boolean; q?: string; since?: Date; until?: Date; limit?: number }): Promise<Array<Recording & { proposed: number; approved: number }>> {
  const params: unknown[] = [];
  const where: string[] = [];
  if (!opts.owner) { params.push(opts.accountId); where.push(`r.account_id IS NOT DISTINCT FROM $${params.length}`); }
  if (opts.q?.trim()) { params.push(`%${opts.q.trim().replace(/[\\%_]/g, (c) => `\\${c}`)}%`); where.push(`(r.transcript ILIKE $${params.length} OR r.summary ILIKE $${params.length} OR r.context_label ILIKE $${params.length})`); }
  if (opts.since) { params.push(opts.since); where.push(`r.created_at >= $${params.length}`); }
  if (opts.until) { params.push(opts.until); where.push(`r.created_at < $${params.length}`); }
  params.push(Math.min(Math.max(opts.limit ?? 50, 1), 200));
  const { rows } = await pool.query(
    `SELECT ${COLS.split(", ").map((c) => (c.includes(" ") ? c.replace(/^audio_sealed/, "r.audio_sealed") : `r.${c}`)).join(", ")},
            (SELECT count(*)::int FROM voice_proposals p WHERE p.recording_id = r.id AND p.status = 'proposed') AS proposed,
            (SELECT count(*)::int FROM voice_proposals p WHERE p.recording_id = r.id AND p.status = 'approved') AS approved
       FROM voice_recordings r ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY r.created_at DESC LIMIT $${params.length}`, params);
  return rows.map((r) => ({ ...toRecording(r), proposed: Number(r.proposed), approved: Number(r.approved) }));
}

export async function setTranscript(id: number, transcript: string): Promise<void> {
  await pool.query("UPDATE voice_recordings SET transcript = $2, transcript_source = CASE WHEN transcript = $2 THEN transcript_source ELSE 'edited' END, updated_at = now() WHERE id = $1", [id, transcript]);
}

export async function markAnalysing(id: number): Promise<boolean> {
  const { rowCount } = await pool.query("UPDATE voice_recordings SET status = 'analysing', analysis_error = NULL, updated_at = now() WHERE id = $1 AND status <> 'analysing'", [id]);
  return (rowCount ?? 0) > 0;
}

/** The analysis and its proposals. Proposals already approved or dismissed are kept; only open ones are replaced. */
export async function saveAnalysis(id: number, summary: string, analysis: unknown, proposals: Proposal[]): Promise<void> {
  await inTransaction(async (c) => {
    await c.query("UPDATE voice_recordings SET status = 'analysed', summary = $2, analysis = $3, analysis_error = NULL, analysed_at = now(), updated_at = now() WHERE id = $1", [id, summary, JSON.stringify(analysis)]);
    await c.query("DELETE FROM voice_proposals WHERE recording_id = $1 AND status = 'proposed'", [id]);
    const start = Number((await c.query("SELECT COALESCE(max(position), -1) + 1 AS n FROM voice_proposals WHERE recording_id = $1", [id])).rows[0].n);
    for (const [i, p] of proposals.entries()) {
      await c.query(
        `INSERT INTO voice_proposals (recording_id, position, kind, certainty, department, risk, title, detail, people, channel, record_id, duplicate_of, due, ambiguity)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
        [id, start + i, p.kind, p.certainty, p.department, p.risk, p.title, p.detail, p.people, p.channel, p.recordId, p.duplicateOf, p.due, p.ambiguity],
      );
    }
  });
}

export async function failAnalysis(id: number, error: string): Promise<void> {
  await pool.query("UPDATE voice_recordings SET status = 'failed', analysis_error = $2, updated_at = now() WHERE id = $1", [id, error.slice(0, 400)]);
}

export async function editProposal(id: number, e: { title: string; detail: string; due: string | null; people: string[] }): Promise<void> {
  await pool.query("UPDATE voice_proposals SET title = $2, detail = $3, due = $4, people = $5 WHERE id = $1 AND status = 'proposed'", [id, e.title, e.detail, e.due, e.people]);
}

export async function decideProposal(id: number, d: { status: StoredProposal["status"]; by: string; outcome: string; targetKind?: string | null; targetId?: string | null; undo?: unknown }): Promise<void> {
  await pool.query(
    "UPDATE voice_proposals SET status = $2, decided_by = $3, decided_at = now(), outcome = $4, target_kind = COALESCE($5, target_kind), target_id = COALESCE($6, target_id), undo = COALESCE($7, undo) WHERE id = $1",
    [id, d.status, d.by, d.outcome.slice(0, 400), d.targetKind ?? null, d.targetId ?? null, d.undo === undefined ? null : JSON.stringify(d.undo)],
  );
}

export async function audioOf(id: number): Promise<{ sealed: string; type: string } | null> {
  const { rows } = await pool.query("SELECT audio_sealed, audio_type FROM voice_recordings WHERE id = $1 AND audio_sealed IS NOT NULL", [id]);
  return rows[0] ? { sealed: String(rows[0].audio_sealed), type: String(rows[0].audio_type ?? "audio/webm") } : null;
}

export async function deleteAudio(id: number): Promise<void> {
  await pool.query("UPDATE voice_recordings SET audio_sealed = NULL, audio_type = NULL, audio_bytes = NULL, updated_at = now() WHERE id = $1", [id]);
}

/** The recording, its transcript, audio and open proposals. Records already created from approved proposals stay (they're the board's now). */
export async function deleteRecording(id: number): Promise<void> {
  await pool.query("DELETE FROM voice_recordings WHERE id = $1", [id]);
}

/** Approved and open proposals in a period, for the recap workspace. */
export async function proposalsBetween(since: Date, until: Date, opts: { accountId: number | null; owner: boolean }): Promise<Array<StoredProposal & { author: string; mode: string }>> {
  const params: unknown[] = [since, until];
  let who = "";
  if (!opts.owner) { params.push(opts.accountId); who = ` AND r.account_id IS NOT DISTINCT FROM $${params.length}`; }
  const { rows } = await pool.query(
    `SELECT p.*, r.author, r.mode FROM voice_proposals p JOIN voice_recordings r ON r.id = p.recording_id
      WHERE r.created_at >= $1 AND r.created_at < $2 AND p.status IN ('proposed', 'approved')${who} ORDER BY p.status DESC, p.created_at`, params);
  return rows.map((r) => ({ ...toProposal(r), author: String(r.author), mode: String(r.mode) }));
}
