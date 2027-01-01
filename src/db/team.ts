/**
 * Team: knowledge and policies (versioned, with acknowledgements), goals,
 * internal cases, hiring, and the delivery facts behind workforce metrics.
 * Rules in team/rules.ts.
 */
import type { DeliveryFact } from "../team/rules.js";
import { slugOf } from "../team/rules.js";
import { audit } from "./audit.js";
import { inTransaction, pool } from "./pool.js";

// ── knowledge ────────────────────────────────────────────────────────────────
export interface Article { id: number; slug: string; title: string; body: string; kind: string; audience: string; version: number; published: boolean; updatedAt: Date; updatedBy: string; acked: boolean }

export async function listArticles(opts: { managers: boolean; drafts: boolean; accountId: number | null }): Promise<Article[]> {
  const { rows } = await pool.query(
    `SELECT a.*, EXISTS (SELECT 1 FROM knowledge_acks k WHERE k.article_id = a.id AND k.account_id = $3 AND k.version = a.version) AS acked
       FROM knowledge_articles a WHERE ($1 OR a.audience = 'everyone') AND ($2 OR a.published) ORDER BY a.kind, a.title`,
    [opts.managers, opts.drafts, opts.accountId],
  );
  return rows.map((r) => ({ id: Number(r.id), slug: String(r.slug), title: String(r.title), body: String(r.body), kind: String(r.kind), audience: String(r.audience), version: Number(r.version), published: Boolean(r.published), updatedAt: r.updated_at, updatedBy: String(r.updated_by), acked: Boolean(r.acked) }));
}

/** Save an article: a new version every time the text changes; the old one is kept. */
export async function saveArticle(a: { id: number | null; title: string; body: string; kind: string; audience: string; published: boolean; by: string }): Promise<number> {
  return inTransaction(async (c) => {
    let id = a.id;
    if (!id) {
      let slug = slugOf(a.title);
      const taken = await c.query("SELECT 1 FROM knowledge_articles WHERE slug = $1", [slug]);
      if (taken.rows.length) slug = `${slug}-${Date.now().toString(36)}`;
      const { rows } = await c.query("INSERT INTO knowledge_articles (slug, title, body, kind, audience, published, updated_by) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id", [slug, a.title, a.body, a.kind, a.audience, a.published, a.by]);
      id = Number(rows[0].id);
      await c.query("INSERT INTO knowledge_versions (article_id, version, title, body, saved_by) VALUES ($1, 1, $2, $3, $4)", [id, a.title, a.body, a.by]);
    } else {
      const { rows } = await c.query("SELECT title, body, version FROM knowledge_articles WHERE id = $1 FOR UPDATE", [id]);
      if (!rows[0]) return 0;
      const changed = rows[0].title !== a.title || rows[0].body !== a.body;
      const version = Number(rows[0].version) + (changed ? 1 : 0);
      await c.query("UPDATE knowledge_articles SET title = $2, body = $3, kind = $4, audience = $5, published = $6, version = $7, updated_by = $8, updated_at = now() WHERE id = $1", [id, a.title, a.body, a.kind, a.audience, a.published, version, a.by]);
      if (changed) await c.query("INSERT INTO knowledge_versions (article_id, version, title, body, saved_by) VALUES ($1, $2, $3, $4, $5)", [id, version, a.title, a.body, a.by]);
    }
    await audit({ action: "knowledge.saved", entityType: "knowledge_article", entityId: id, after: { title: a.title, kind: a.kind, published: a.published } }, c);
    return id;
  });
}

export async function acknowledge(articleId: number, accountId: number): Promise<void> {
  await pool.query("INSERT INTO knowledge_acks (article_id, account_id, version) SELECT id, $2, version FROM knowledge_articles WHERE id = $1 AND published ON CONFLICT DO NOTHING", [articleId, accountId]);
}

export async function ackCounts(): Promise<Map<number, number>> {
  const { rows } = await pool.query("SELECT a.id, count(k.account_id)::int AS n FROM knowledge_articles a LEFT JOIN knowledge_acks k ON k.article_id = a.id AND k.version = a.version WHERE a.kind = 'policy' GROUP BY a.id");
  return new Map(rows.map((r) => [Number(r.id), Number(r.n)]));
}

// ── goals ────────────────────────────────────────────────────────────────────
export interface Goal { id: number; title: string; metric: string; target: number; manualValue: number | null; dueDate: string | null; owner: string; status: string }
export async function listGoals(): Promise<Goal[]> {
  const { rows } = await pool.query("SELECT *, to_char(due_date, 'YYYY-MM-DD') AS due FROM goals WHERE status = 'active' OR created_at > now() - interval '90 days' ORDER BY status, due_date NULLS LAST");
  return rows.map((r) => ({ id: Number(r.id), title: String(r.title), metric: String(r.metric), target: Number(r.target), manualValue: r.manual_value === null ? null : Number(r.manual_value), dueDate: r.due, owner: String(r.owner_label), status: String(r.status) }));
}
export async function saveGoal(g: { title: string; metric: string; target: number; dueDate: string | null; owner: string }): Promise<number> {
  const { rows } = await pool.query("INSERT INTO goals (title, metric, target, due_date, owner_label) VALUES ($1, $2, $3, $4, $5) RETURNING id", [g.title, g.metric, g.target, g.dueDate, g.owner]);
  await audit({ action: "goal.created", entityType: "goal", entityId: Number(rows[0].id), after: g });
  return Number(rows[0].id);
}
export async function updateGoal(id: number, change: { status?: string; manualValue?: number | null }): Promise<void> {
  await pool.query("UPDATE goals SET status = COALESCE($2, status), manual_value = CASE WHEN $4 THEN $3 ELSE manual_value END WHERE id = $1", [id, change.status ?? null, change.manualValue ?? null, change.manualValue !== undefined]);
  await audit({ action: "goal.updated", entityType: "goal", entityId: id, after: change });
}

/** The live value for each automatic goal metric. Revenue is the last complete month, in dollars. */
export async function goalValues(onTimeRate: number | null): Promise<Record<string, number | null>> {
  const [rev, up, shorts] = await Promise.all([
    pool.query(`SELECT COALESCE(sum(amount_cents), 0)::bigint AS c FROM fin_income WHERE period_start >= date_trunc('month', now() - interval '1 month') AND period_start < date_trunc('month', now())`),
    pool.query("SELECT count(*)::int AS n FROM records WHERE uploaded_at >= date_trunc('month', now() AT TIME ZONE 'America/New_York') AT TIME ZONE 'America/New_York'"),
    pool.query("SELECT count(*)::int AS n FROM short_items WHERE state = 'ready'"),
  ]);
  return { monthly_revenue: Number(rev.rows[0].c) / 100, uploads_month: Number(up.rows[0].n), shorts_ready: Number(shorts.rows[0].n), deliverables_on_time: onTimeRate === null ? null : Math.round(onTimeRate * 100) };
}

// ── delivery facts ───────────────────────────────────────────────────────────
export async function deliveryFacts(days = 90): Promise<DeliveryFact[]> {
  const { rows } = await pool.query(
    `SELECT d.person_id, d.due_at, d.state,
            (SELECT min(submitted_at) FROM deliverable_versions v WHERE v.deliverable_id = d.id) AS first_sub,
            (SELECT max(reviewed_at) FROM deliverable_versions v WHERE v.deliverable_id = d.id AND v.review = 'approved') AS approved_at,
            (SELECT count(*)::int FROM deliverable_versions v WHERE v.deliverable_id = d.id) AS versions
       FROM deliverables d WHERE d.person_id IS NOT NULL AND (d.state <> 'approved' OR d.updated_at > now() - make_interval(days => $1)) AND d.state <> 'cancelled'`, [days]);
  return rows.map((r) => ({ personId: Number(r.person_id), dueAt: r.due_at ?? null, approvedAt: r.approved_at ?? null, firstSubmittedAt: r.first_sub ?? null, versions: Number(r.versions), state: String(r.state) }));
}

// ── cases ────────────────────────────────────────────────────────────────────
export interface TeamCase { id: number; personId: number | null; person: string | null; kind: string; summary: string; status: string; outcome: string; openedBy: string; openedAt: Date; notes: Array<{ note: string; by: string; at: Date }> }
export async function listCases(): Promise<TeamCase[]> {
  const { rows } = await pool.query(`SELECT c.*, pe.display_name, COALESCE((SELECT json_agg(json_build_object('note', n.note, 'by', n.by_label, 'at', n.at) ORDER BY n.at) FROM team_case_notes n WHERE n.case_id = c.id), '[]') AS notes
    FROM team_cases c LEFT JOIN people pe ON pe.id = c.person_id ORDER BY (c.status = 'open') DESC, c.opened_at DESC LIMIT 200`);
  return rows.map((r) => ({ id: Number(r.id), personId: r.person_id === null ? null : Number(r.person_id), person: r.display_name ?? null, kind: String(r.kind), summary: String(r.summary), status: String(r.status), outcome: String(r.outcome), openedBy: String(r.opened_by), openedAt: r.opened_at, notes: (r.notes as Array<{ note: string; by: string; at: string }>).map((n) => ({ note: n.note, by: n.by, at: new Date(n.at) })) }));
}
export async function openCase(c: { personId: number | null; kind: string; summary: string; by: string }): Promise<number> {
  const { rows } = await pool.query("INSERT INTO team_cases (person_id, kind, summary, opened_by) VALUES ($1, $2, $3, $4) RETURNING id", [c.personId, c.kind, c.summary, c.by]);
  // The audit keeps that a case exists, not what it says.
  await audit({ action: "case.opened", entityType: "team_case", entityId: Number(rows[0].id), after: { kind: c.kind } });
  return Number(rows[0].id);
}
export async function addCaseNote(id: number, note: string, by: string): Promise<void> {
  await pool.query("INSERT INTO team_case_notes (case_id, note, by_label) SELECT id, $2, $3 FROM team_cases WHERE id = $1", [id, note, by]);
}
export async function closeCase(id: number, status: "resolved" | "withdrawn", outcome: string, by: string): Promise<boolean> {
  const r = await pool.query("UPDATE team_cases SET status = $2, outcome = $3, resolved_by = $4, resolved_at = now() WHERE id = $1 AND status = 'open' RETURNING id", [id, status, outcome, by]);
  if (r.rows.length) await audit({ action: `case.${status}`, entityType: "team_case", entityId: id });
  return r.rows.length > 0;
}

// ── hiring ───────────────────────────────────────────────────────────────────
export interface Candidate { id: number; name: string; role: string; stage: string; portfolio: string; note: string; updatedAt: Date }
export async function listCandidates(): Promise<Candidate[]> {
  const { rows } = await pool.query("SELECT * FROM hiring_candidates WHERE stage NOT IN ('declined', 'withdrawn', 'hired') OR updated_at > now() - interval '60 days' ORDER BY updated_at DESC LIMIT 200");
  return rows.map((r) => ({ id: Number(r.id), name: String(r.name), role: String(r.role), stage: String(r.stage), portfolio: String(r.portfolio), note: String(r.note), updatedAt: r.updated_at }));
}
export async function addCandidate(c: { name: string; role: string; portfolio: string; note: string; by: string }): Promise<number> {
  const { rows } = await pool.query("INSERT INTO hiring_candidates (name, role, portfolio, note, updated_by) VALUES ($1, $2, $3, $4, $5) RETURNING id", [c.name, c.role, c.portfolio, c.note, c.by]);
  await audit({ action: "hiring.added", entityType: "candidate", entityId: Number(rows[0].id), after: { role: c.role } });
  return Number(rows[0].id);
}
export async function moveCandidate(id: number, stage: string, by: string): Promise<string | null> {
  const { rows } = await pool.query("SELECT stage FROM hiring_candidates WHERE id = $1", [id]);
  if (!rows[0]) return null;
  await pool.query("UPDATE hiring_candidates SET stage = $2, updated_by = $3, updated_at = now() WHERE id = $1", [id, stage, by]);
  await audit({ action: "hiring.moved", entityType: "candidate", entityId: id, before: { stage: rows[0].stage }, after: { stage } });
  return String(rows[0].stage);
}
