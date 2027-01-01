/**
 * System health and data quality (Sprint 02 §36, §40): read-only checks with
 * fixed SQL. Each says what it found, why it matters and where to fix it. No
 * check changes anything; fixes go through the normal pages (with audit and
 * Undo). Orphan counts come from ops/inventory.ts's LOGICAL_RELATIONS.
 */
import { LOGICAL_RELATIONS } from "../ops/inventory.js";
import { CHANNELS } from "../catalog.js";
import { pool, sslMode } from "./pool.js";

export interface QualityCheck { id: string; label: string; count: number; why: string; fix: { label: string; href: string } | null; samples: string[] }

const ident = (s: string) => `"${s.replace(/"/g, '""')}"`;

export async function qualityChecks(): Promise<QualityCheck[]> {
  const names = CHANNELS.map((c) => c.name);
  const out: QualityCheck[] = [];
  const unknown = async (table: string, label: string, href: string) => {
    const { rows } = await pool.query(`SELECT channel, count(*)::int AS n FROM ${ident(table)} WHERE channel IS NOT NULL AND NOT (channel = ANY($1::text[])) GROUP BY channel ORDER BY 2 DESC LIMIT 5`, [names]);
    out.push({ id: `unknown-channel-${table}`, label, count: rows.reduce((n, r) => n + Number(r.n), 0), why: "A channel name the board doesn't know (renamed or removed). These don't show on channel pages or totals.", fix: { label: "Channels in Settings", href: href }, samples: rows.map((r) => `${r.channel} (${r.n})`) });
  };
  await unknown("records", "Videos on a channel the board doesn't know", "/settings#channels");
  await unknown("deliverables", "Deliverables on a channel the board doesn't know", "/production/deliverables");
  await unknown("short_items", "Shorts on a channel the board doesn't know", "/production/shorts");

  const q = async (id: string, label: string, sql: string, why: string, fix: QualityCheck["fix"], sample?: string) => {
    const { rows } = await pool.query(sql);
    const s = sample ? (await pool.query(sample)).rows.map((r) => String(r.s)) : [];
    out.push({ id, label, count: Number(rows[0]?.n ?? 0), why, fix, samples: s });
  };
  await q("accounts-unlinked", "Editor and narrator accounts not linked to a person",
    "SELECT count(*)::int AS n FROM accounts WHERE status = 'active' AND role IN ('editor', 'narrator') AND person_id IS NULL",
    "Their My assignments page stays empty until the account is linked to a person on the team.", { label: "Settings → Security", href: "/settings/security" },
    "SELECT display_name AS s FROM accounts WHERE status = 'active' AND role IN ('editor', 'narrator') AND person_id IS NULL LIMIT 5");
  await q("people-no-finance", "Narrators without a Finance record",
    "SELECT count(*)::int AS n FROM people WHERE status = 'active' AND 'narrator' = ANY(roles) AND fin_person_id IS NULL",
    "Their invoices can't be sent or checked until they're linked to a Finance person.", { label: "Team & workload", href: "/people" });
  await q("deliverables-unassigned", "Open deliverables with nobody on them",
    "SELECT count(*)::int AS n FROM deliverables WHERE state IN ('open', 'changes') AND person_id IS NULL",
    "Nobody sees them on My assignments.", { label: "Scheduling", href: "/production/schedule#suggest" });
  await q("deliverables-no-deadline", "Open deliverables without a deadline",
    "SELECT count(*)::int AS n FROM deliverables WHERE state IN ('open', 'changes') AND due_at IS NULL",
    "They never count as late and don't show on the timeline.", { label: "Deliverables", href: "/production/deliverables" });
  await q("expenses-unpaid-old", "Contractor work unpaid for more than 60 days",
    "SELECT count(*)::int AS n FROM fin_expenses WHERE type = 'contractor' AND status = 'unpaid' AND date < now() - interval '60 days'",
    "Either it was paid and not recorded, or it's owed. Check and record it.", { label: "Finance → Expenses", href: "/finance/expenses" });
  await q("invoices-stuck", "Invoices approved but past their payment window",
    "SELECT count(*)::int AS n FROM fin_invoices WHERE status = 'approved' AND pay_window_start < now() - interval '10 days'",
    "The window passed without a payment recorded.", { label: "Invoices", href: "/finance/invoices#queue" });
  await q("publications-review", "Upload matches waiting for a decision",
    "SELECT count(*)::int AS n FROM publication_matches WHERE status = 'review'",
    "Until decided, these videos are neither marked uploaded nor reported missed.", { label: "Publications", href: "/publications" });

  for (const rel of LOGICAL_RELATIONS) {
    const exists = await pool.query("SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1 AND column_name = $2", [rel.child, rel.column]);
    if (!exists.rows.length) continue;
    const { rows } = await pool.query(`SELECT count(*)::int AS n FROM ${ident(rel.child)} c WHERE c.${ident(rel.column)} IS NOT NULL AND NOT EXISTS (SELECT 1 FROM ${ident(rel.parent)} p WHERE p.${ident(rel.key)}::text = c.${ident(rel.column)}::text)`);
    out.push({ id: `orphan-${rel.child}-${rel.column}`, label: `Orphaned links: ${rel.name}`, count: Number(rows[0].n), why: "Rows pointing at something that no longer exists. Kept, never deleted automatically; usually left by older versions.", fix: null, samples: [] });
  }
  return out;
}

export interface SystemHealth {
  tls: string; migrations: { count: number; last: string | null }; identity: { role: string | null; markedAt: Date | null } | null;
  lastRelease: { at: Date; commit: string | null; outcome: string } | null; lastBackup: { at: Date; ok: boolean } | null;
  jobs: { ok: number; failing: number; paused: number }; dbSizeMb: number | null; sessions: number; legacyLogin: boolean;
}

export async function systemHealth(): Promise<SystemHealth> {
  const safe = async <T>(f: () => Promise<T>, fallback: T): Promise<T> => f().catch((err) => (console.error("[system] a health read failed:", err), fallback));
  const [mig, ident2, rel, backup, jobs, size, sessions, legacy] = await Promise.all([
    safe(() => pool.query("SELECT count(*)::int AS n, max(name) AS last FROM schema_migrations"), { rows: [{ n: 0, last: null }] } as never),
    safe(() => pool.query("SELECT role, marked_at FROM db_identity ORDER BY marked_at DESC LIMIT 1"), { rows: [] } as never),
    safe(() => pool.query("SELECT COALESCE(finished_at, started_at) AS at, target_commit AS commit, result AS outcome FROM release_runs ORDER BY id DESC LIMIT 1"), { rows: [] } as never),
    safe(() => pool.query("SELECT COALESCE(finished_at, started_at) AS at, ok FROM backup_runs WHERE kind = 'backup' ORDER BY id DESC LIMIT 1"), { rows: [] } as never),
    safe(() => pool.query("SELECT count(*) FILTER (WHERE paused)::int AS paused, count(*) FILTER (WHERE consecutive_failures >= alert_after_failures)::int AS failing, count(*)::int AS total FROM job_state"), { rows: [{ paused: 0, failing: 0, total: 0 }] } as never),
    safe(() => pool.query("SELECT pg_database_size(current_database()) / 1048576 AS mb"), { rows: [{ mb: null }] } as never),
    safe(() => pool.query("SELECT count(*)::int AS n FROM sessions WHERE revoked_at IS NULL AND expires_at > now()"), { rows: [{ n: 0 }] } as never),
    safe(() => pool.query("SELECT value FROM app_settings WHERE key = 'legacy_login'"), { rows: [] } as never),
  ]);
  const j = jobs.rows[0] ?? { paused: 0, failing: 0, total: 0 };
  return {
    tls: sslMode(),
    migrations: { count: Number(mig.rows[0]?.n ?? 0), last: mig.rows[0]?.last ?? null },
    identity: ident2.rows[0] ? { role: ident2.rows[0].role ?? null, markedAt: ident2.rows[0].marked_at ?? null } : null,
    lastRelease: rel.rows[0] ? { at: rel.rows[0].at, commit: rel.rows[0].commit ?? null, outcome: String(rel.rows[0].outcome) } : null,
    lastBackup: backup.rows[0] ? { at: backup.rows[0].at, ok: Boolean(backup.rows[0].ok) } : null,
    jobs: { ok: Number(j.total) - Number(j.failing) - Number(j.paused), failing: Number(j.failing), paused: Number(j.paused) },
    dbSizeMb: size.rows[0]?.mb === null || size.rows[0]?.mb === undefined ? null : Number(size.rows[0].mb),
    sessions: Number(sessions.rows[0]?.n ?? 0),
    legacyLogin: legacy.rows[0]?.value !== "disabled",
  };
}
