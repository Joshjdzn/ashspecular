/**
 * Identity reconciliation facts (Sprint 03 §8). A name seen in the records is
 * linked to a person only when someone decides (person_aliases.decided_at);
 * a decision can be undone, and every decision is audited. Nothing here links
 * anything on its own.
 */
import { CHANNELS } from "../catalog.js";
import { audit } from "./audit.js";
import { inTransaction, pool } from "./pool.js";

export interface AliasRow { alias: string; source: string; uses: number; personId: number | null; decidedAt: Date | null; decidedBy: string | null }

/** Every editor name on an assignment, with what's been decided about it. */
export async function aliasRows(): Promise<AliasRow[]> {
  const { rows } = await pool.query(
    `WITH seen AS (SELECT e.editor AS alias, count(*)::int AS uses FROM edit_assignments e WHERE coalesce(trim(e.editor), '') <> '' GROUP BY e.editor)
     SELECT coalesce(s.alias, a.alias) AS alias, coalesce(a.source, 'editor') AS source, coalesce(s.uses, 0) AS uses, a.person_id, a.decided_at, a.decided_by
       FROM seen s FULL JOIN (SELECT * FROM person_aliases WHERE source = 'editor') a ON a.alias = s.alias
      ORDER BY (a.decided_at IS NULL) DESC, coalesce(s.uses, 0) DESC, 1`,
  );
  return rows.map((r) => ({ alias: String(r.alias), source: String(r.source), uses: Number(r.uses), personId: r.person_id === null ? null : Number(r.person_id), decidedAt: r.decided_at, decidedBy: r.decided_by }));
}

export async function activePeople(): Promise<Array<{ id: number; label: string }>> {
  const { rows } = await pool.query("SELECT id, display_name FROM people WHERE status <> 'archived' ORDER BY display_name");
  return rows.map((r) => ({ id: Number(r.id), label: String(r.display_name) }));
}

/** Decide what a name is: a person (personId) or nobody on the team (null). */
export async function decideAlias(alias: string, source: "editor", personId: number | null, by: string): Promise<void> {
  await inTransaction(async (c) => {
    const before = (await c.query("SELECT person_id, decided_at FROM person_aliases WHERE alias = $1 AND source = $2 FOR UPDATE", [alias, source])).rows[0] ?? null;
    await c.query(
      `INSERT INTO person_aliases (alias, source, person_id, decided_at, decided_by) VALUES ($1, $2, $3, now(), $4)
       ON CONFLICT (alias, source) DO UPDATE SET person_id = EXCLUDED.person_id, decided_at = now(), decided_by = EXCLUDED.decided_by`,
      [alias, source, personId, by.slice(0, 120)],
    );
    await audit({ action: "identity.alias.decided", entityType: "person_alias", entityId: `${source}:${alias}`, before: before ? { personId: before.person_id, decided: Boolean(before.decided_at) } : null, after: { personId, notAPerson: personId === null } }, c);
  });
}

/** Undo a decision: the name goes back to the queue. */
export async function undecideAlias(alias: string, source: "editor", by: string): Promise<void> {
  await inTransaction(async (c) => {
    const r = await c.query("UPDATE person_aliases SET person_id = NULL, decided_at = NULL, decided_by = $3 WHERE alias = $1 AND source = $2 RETURNING id", [alias, source, by.slice(0, 120)]);
    if (r.rows[0]) await audit({ action: "identity.alias.reopened", entityType: "person_alias", entityId: `${source}:${alias}` }, c);
  });
}

/** Channel names in the records the board doesn't know now, with what the rename history says they became (never changed here). */
export async function unknownChannelNames(): Promise<Array<{ name: string; rows: number; becomes: string | null }>> {
  const names = CHANNELS.map((c) => c.name);
  const { rows } = await pool.query(
    `SELECT channel, sum(n)::int AS n FROM (
       SELECT channel, count(*) AS n FROM records WHERE channel IS NOT NULL AND NOT (channel = ANY($1::text[])) GROUP BY channel
       UNION ALL SELECT channel, count(*) FROM deliverables WHERE channel IS NOT NULL AND NOT (channel = ANY($1::text[])) GROUP BY channel
     ) x GROUP BY channel ORDER BY 2 DESC LIMIT 50`, [names]);
  const hist = await pool.query("SELECT DISTINCT ON (lower(old_name)) lower(old_name) AS old, channel_id FROM channel_name_history ORDER BY lower(old_name), renamed_at DESC");
  const byOld = new Map(hist.rows.map((h) => [String(h.old), String(h.channel_id)]));
  return rows.map((r) => {
    const id = byOld.get(String(r.channel).toLowerCase());
    return { name: String(r.channel), rows: Number(r.n), becomes: id ? CHANNELS.find((c) => c.id === id)?.name ?? null : null };
  });
}
