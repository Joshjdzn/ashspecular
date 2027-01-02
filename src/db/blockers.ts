/**
 * What the gap list and the turnaround table read (production/blockers.ts has
 * the rules). Both take a channel scope, so a limited manager sees only
 * their own channels.
 */
import type { ChannelScope } from "../auth/scope.js";
import { scopeClause } from "../auth/scope.js";
import { KIND_LABEL, type DeliverableKind } from "../production/deliverables.js";
import { TURNAROUND_WINDOW_DAYS, type TurnaroundSample } from "../production/blockers.js";
import { pool } from "./pool.js";

/**
 * Work time: from a deliverable being set up to its first version handed in.
 * Review time: from a version handed in to its review. Cancelled work is left
 * out; so is anything handed in before it was set up (imported history).
 */
export async function turnaroundSamples(scope: ChannelScope): Promise<TurnaroundSample[]> {
  const params: unknown[] = [TURNAROUND_WINDOW_DAYS];
  const sc = scopeClause(scope, "d.channel", params);
  const { rows } = await pool.query(
    `SELECT d.kind, 'work' AS stage, EXTRACT(EPOCH FROM (f.first_at - d.created_at)) / 86400 AS days
       FROM deliverables d
       JOIN LATERAL (SELECT min(v.submitted_at) AS first_at FROM deliverable_versions v WHERE v.deliverable_id = d.id) f ON f.first_at IS NOT NULL
      WHERE d.state <> 'cancelled' AND f.first_at >= d.created_at AND f.first_at > now() - make_interval(days => $1)${sc}
     UNION ALL
     SELECT d.kind, 'review', EXTRACT(EPOCH FROM (v.reviewed_at - v.submitted_at)) / 86400
       FROM deliverable_versions v JOIN deliverables d ON d.id = v.deliverable_id
      WHERE v.reviewed_at IS NOT NULL AND v.reviewed_at >= v.submitted_at AND v.reviewed_at > now() - make_interval(days => $1)${sc}`,
    params,
  );
  return rows.map((r) => ({ kind: String(r.kind), stage: r.stage as "work" | "review", days: Number(r.days) }));
}

/** Open deliverables with their due day (ET) and, for those waiting on review, the day the latest version came in. */
export async function openDeliverables(scope: ChannelScope): Promise<Array<{ id: number; recordId: number | null; channel: string; kind: string; kindLabel: string; title: string; person: string | null; state: string; dueDay: string | null; waitingSince: string | null; airDate: string | null }>> {
  const params: unknown[] = [];
  const { rows } = await pool.query(
    `SELECT d.id, d.record_id, d.channel, d.kind, d.state, pe.display_name AS person,
            COALESCE(CASE WHEN r.id IS NOT NULL THEN concat_ws(' · ', r.code, r.title) END, NULLIF(d.title, ''), d.kind) AS title,
            to_char(d.due_at AT TIME ZONE 'America/New_York', 'YYYY-MM-DD') AS due, to_char(r.air_date, 'YYYY-MM-DD') AS air,
            (SELECT to_char(max(v.submitted_at) AT TIME ZONE 'America/New_York', 'YYYY-MM-DD') FROM deliverable_versions v WHERE v.deliverable_id = d.id AND v.review = 'pending') AS waiting
       FROM deliverables d LEFT JOIN people pe ON pe.id = d.person_id LEFT JOIN records r ON r.id = d.record_id
      WHERE d.state IN ('open', 'changes', 'submitted') AND (r.id IS NULL OR (r.status <> 'removed' AND r.uploaded_at IS NULL))${scopeClause(scope, "d.channel", params)}
      ORDER BY d.due_at NULLS LAST, d.id LIMIT 1000`,
    params,
  );
  return rows.map((r) => ({
    id: Number(r.id), recordId: r.record_id === null ? null : Number(r.record_id), channel: String(r.channel), kind: String(r.kind),
    kindLabel: KIND_LABEL[r.kind as DeliverableKind] ?? String(r.kind), title: String(r.title), person: r.person ?? null, state: String(r.state),
    dueDay: r.due ?? null, waitingSince: r.waiting ?? null, airDate: r.air ?? null,
  }));
}
