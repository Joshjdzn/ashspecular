/**
 * A canonical inventory of a database, for proving preservation across a
 * backup/restore or a migration. Reads only.
 *
 * For every table: its columns, row count, and a content fingerprint — an md5
 * over each row's text in primary-key order, computed in PostgreSQL so no
 * data leaves the server. Fingerprints are taken over a chosen column list,
 * so after a migration that ADDS columns the legacy columns can still be
 * compared exactly (`columnsFrom`). Also: sequences, constraints, indexes,
 * migrations applied, attachment bytes, encrypted settings and whether each
 * still decrypts, and the stable identifiers of the records that matter most
 * (video ids, record ids and codes, channel names, expense ids…).
 *
 * The inventory holds identifiers and hashes, never row contents, but it is
 * still operational data: keep it with the backups, not in the repository.
 */
import type pg from "pg";
import { SEALED_LOCATIONS } from "../db/crypto.js";

export interface TableInventory {
  columns: string[];
  rows: number;
  fingerprint: string;
  /** The columns the fingerprint covers (all, or a given legacy list). */
  fingerprintColumns: string[];
  /** One fingerprint per column (rows in primary-key order): changes are found column by column. */
  columnFingerprints?: Record<string, string>;
  /** One hash per row over the fingerprint columns, keyed by its primary key (inventory version 3): every existing row is checked on its own. */
  rowHashes?: Record<string, string>;
  /** Tables without a primary key: the sorted row hashes (a multiset). */
  multiset?: string[];
}

/**
 * Named per-record transformations a release may be approved to make. The
 * before-side row hash is taken with the transformation applied, so each row
 * must come out exactly as the transformation says — a row changed any other
 * way is a problem. Fixed list: never SQL from a file.
 */
export const TRANSFORMS = {
  /** An empty array becomes NULL (074: accounts/invitations channels, where '{}' used to mean all). */
  empty_array_to_null: (col: string) => `NULLIF(${col}, '{}')`,
} as const;
export type TransformName = keyof typeof TRANSFORMS;

/**
 * Relationships the schema doesn't enforce with a foreign key, inventoried
 * by how many rows point at nothing. A migration must not add orphans.
 */
export const LOGICAL_RELATIONS: Array<{ name: string; child: string; column: string; parent: string; key: string }> = [
  { name: "records.posted_video_id → uploads", child: "records", column: "posted_video_id", parent: "uploads", key: "video_id" },
  { name: "video_views.video_id → uploads", child: "video_views", column: "video_id", parent: "uploads", key: "video_id" },
  { name: "edit_assignments.record_id → records", child: "edit_assignments", column: "record_id", parent: "records", key: "id" },
  { name: "vo_assignments.record_id → records", child: "vo_assignments", column: "record_id", parent: "records", key: "id" },
  { name: "fin_expenses.person_id → fin_people", child: "fin_expenses", column: "person_id", parent: "fin_people", key: "id" },
];

export interface Inventory {
  takenAt: string;
  database: string;
  serverVersion: string;
  migrations: { count: number; last: string | null; names: string[] };
  tables: Record<string, TableInventory>;
  sequences: Record<string, number | null>;
  constraints: string[];
  indexes: string[];
  identifiers: Record<string, string[]>;
  attachments: { count: number; bytes: number; fingerprint: string };
  encryptedSettings: { total: number; readable: number | null; keys: string[]; readableKeys?: string[] };
  /** 3 = per-row hashes and per-key decryptability (Sprint 03). Older inventories can't authorise a release. */
  version?: number;
  /** Rows per logical relationship that point at nothing. */
  orphans?: Record<string, number>;
}

/** A transformation a release is approved to make, with its invariant (S02 preservation gate). */
export interface ExpectedChange {
  table: string;
  /** How its row count may change: "same" (default), "grow" (never shrink), or an exact delta. */
  rows?: "same" | "grow" | { delta: number };
  /** Columns whose content may change (a documented backfill). Every other column must match exactly. */
  columns?: string[];
  /** Per-column named transformations (TRANSFORMS): each existing row must equal its transformed self. Preferred over `columns`. */
  transforms?: Record<string, TransformName>;
  /** Constraint names a migration is approved to redefine (e.g. a widened CHECK). */
  constraints?: string[];
  reason: string;
}

/** Stable identifiers per table: what must survive any migration. Chosen here, never from input. */
export const IDENTIFIERS: Array<{ table: string; column: string }> = [
  { table: "records", column: "id" },
  { table: "records", column: "code" },
  { table: "records", column: "source_message_id" },
  { table: "uploads", column: "video_id" },
  { table: "youtube_channels", column: "channel" },
  { table: "video_views", column: "video_id" },
  { table: "compilations", column: "id" },
  { table: "compilation_sources", column: "video_id" },
  { table: "scripts", column: "id" },
  { table: "fin_expenses", column: "id" },
  { table: "fin_income", column: "id" },
  { table: "fin_recurring", column: "id" },
  { table: "fin_people", column: "id" },
  { table: "fin_attachments", column: "id" },
  { table: "narrator_profiles", column: "person_id" },
  { table: "vo_assignments", column: "record_id" },
  { table: "edit_assignments", column: "record_id" },
  { table: "tasks", column: "id" },
  { table: "time_entries", column: "id" },
  { table: "channel_settings", column: "name" },
  { table: "app_settings", column: "key" },
];

const ident = (s: string) => `"${s.replace(/"/g, '""')}"`;

async function columnsOf(db: pg.ClientBase | pg.Pool, table: string): Promise<string[]> {
  const { rows } = await db.query("SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1 ORDER BY ordinal_position", [table]);
  return rows.map((r) => String(r.column_name));
}

async function primaryKey(db: pg.ClientBase | pg.Pool, table: string): Promise<string[]> {
  const { rows } = await db.query(
    `SELECT a.attname FROM pg_index i JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)
      WHERE i.indrelid = ('public.' || quote_ident($1))::regclass AND i.indisprimary ORDER BY array_position(i.indkey, a.attnum)`,
    [table],
  );
  return rows.map((r) => String(r.attname));
}

/** md5 over the rows' text (chosen columns), in primary-key order (or by the row text when there's no key). */
export async function tableFingerprint(db: pg.ClientBase | pg.Pool, table: string, columns: string[]): Promise<string> {
  if (!columns.length) return "";
  const pk = await primaryKey(db, table);
  const rowText = `ROW(${columns.map(ident).join(", ")})::text`;
  const order = pk.length ? pk.map(ident).join(", ") : rowText;
  const { rows } = await db.query(`SELECT coalesce(md5(string_agg(md5(${rowText}), '' ORDER BY ${order})), 'empty') AS f FROM public.${ident(table)}`);
  return String(rows[0].f);
}

/** Each column's fingerprint in one scan: md5 over its values (NULL marked) in primary-key order. */
export async function columnFingerprints(db: pg.ClientBase | pg.Pool, table: string, columns: string[]): Promise<Record<string, string>> {
  if (!columns.length) return {};
  const pk = await primaryKey(db, table);
  const order = pk.length ? pk.map(ident).join(", ") : `ROW(${columns.map(ident).join(", ")})::text`;
  const parts = columns.map((c, i) => `coalesce(md5(string_agg(md5(coalesce(${ident(c)}::text, E'\\x01null')), '' ORDER BY ${order})), 'empty') AS c${i}`);
  const { rows } = await db.query(`SELECT ${parts.join(", ")} FROM public.${ident(table)}`);
  return Object.fromEntries(columns.map((c, i) => [c, String(rows[0][`c${i}`])]));
}

export interface InventoryOptions {
  /** Fingerprint only these columns per table (legacy columns from an earlier inventory). */
  columnsFrom?: Inventory;
  /** Try to decrypt each sealed setting; returns whether it opened. */
  canUnseal?: (sealed: string) => boolean;
  /** Row hashes taken with these per-column transformations applied (table → column → transform). */
  transforms?: Record<string, Record<string, TransformName>>;
}

/** Each row's hash over the given columns (transformed where asked), keyed by its primary key. */
export async function rowHashes(db: pg.ClientBase | pg.Pool, table: string, columns: string[], transforms: Record<string, TransformName> = {}): Promise<{ rows?: Record<string, string>; multiset?: string[] }> {
  if (!columns.length) return {};
  const pk = await primaryKey(db, table);
  const expr = columns.map((c) => (transforms[c] ? TRANSFORMS[transforms[c]!](ident(c)) : ident(c))).join(", ");
  const row = `md5(ROW(${expr})::text)`;
  if (!pk.length) {
    const { rows } = await db.query(`SELECT ${row} AS h FROM public.${ident(table)} ORDER BY 1`);
    return { multiset: rows.map((r) => String(r.h)) };
  }
  const key = pk.length === 1 ? `${ident(pk[0]!)}::text` : `ROW(${pk.map(ident).join(", ")})::text`;
  const { rows } = await db.query(`SELECT ${key} AS k, ${row} AS h FROM public.${ident(table)}`);
  return { rows: Object.fromEntries(rows.map((r) => [String(r.k), String(r.h)])) };
}

export async function takeInventory(db: pg.ClientBase | pg.Pool, opts: InventoryOptions = {}): Promise<Inventory> {
  const meta = await db.query("SELECT current_database() AS db, current_setting('server_version') AS v");
  const { rows: tables } = await db.query("SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY table_name");
  const out: Inventory = {
    takenAt: new Date().toISOString(),
    database: String(meta.rows[0].db),
    serverVersion: String(meta.rows[0].v),
    migrations: { count: 0, last: null, names: [] },
    tables: {},
    sequences: {},
    constraints: [],
    indexes: [],
    identifiers: {},
    attachments: { count: 0, bytes: 0, fingerprint: "" },
    encryptedSettings: { total: 0, readable: null, keys: [] },
    version: 3,
  };
  for (const r of tables) {
    const table = String(r.table_name);
    const columns = await columnsOf(db, table);
    const legacy = opts.columnsFrom?.tables[table]?.columns;
    const fpCols = legacy ? legacy.filter((c) => columns.includes(c)) : columns;
    const count = await db.query(`SELECT count(*)::bigint AS n FROM public.${ident(table)}`);
    const rh = await rowHashes(db, table, fpCols, opts.transforms?.[table]);
    out.tables[table] = { columns, rows: Number(count.rows[0].n), fingerprint: await tableFingerprint(db, table, fpCols), fingerprintColumns: fpCols, columnFingerprints: await columnFingerprints(db, table, columns), ...(rh.rows ? { rowHashes: rh.rows } : {}), ...(rh.multiset ? { multiset: rh.multiset } : {}) };
  }
  if (out.tables.schema_migrations) {
    const { rows } = await db.query("SELECT name FROM schema_migrations ORDER BY name");
    out.migrations = { count: rows.length, last: rows.length ? String(rows.at(-1)!.name) : null, names: rows.map((x) => String(x.name)) };
  }
  const { rows: seqs } = await db.query("SELECT sequencename, last_value FROM pg_sequences WHERE schemaname = 'public' ORDER BY sequencename");
  for (const s of seqs) out.sequences[String(s.sequencename)] = s.last_value === null ? null : Number(s.last_value);
  const { rows: cons } = await db.query(
    `SELECT conrelid::regclass::text || ' ' || conname || ' ' || pg_get_constraintdef(oid) AS c FROM pg_constraint
      WHERE connamespace = 'public'::regnamespace ORDER BY 1`,
  );
  out.constraints = cons.map((c) => String(c.c));
  const { rows: idx } = await db.query("SELECT indexdef FROM pg_indexes WHERE schemaname = 'public' ORDER BY indexname");
  out.indexes = idx.map((i) => String(i.indexdef));
  for (const { table, column } of IDENTIFIERS) {
    if (!out.tables[table]?.columns.includes(column)) continue;
    const { rows } = await db.query(`SELECT DISTINCT ${ident(column)}::text AS v FROM public.${ident(table)} WHERE ${ident(column)} IS NOT NULL ORDER BY 1`);
    out.identifiers[`${table}.${column}`] = rows.map((x) => String(x.v));
  }
  if (out.tables.fin_attachments) {
    const { rows } = await db.query("SELECT count(*)::int AS n, coalesce(sum(length(data)), 0)::bigint AS b, coalesce(md5(string_agg(md5(data), '' ORDER BY id)), 'empty') AS f FROM fin_attachments");
    out.attachments = { count: Number(rows[0].n), bytes: Number(rows[0].b), fingerprint: String(rows[0].f) };
  }
  // Every sealed credential (crypto.ts SEALED_LOCATIONS): which exist, and how many still open.
  const sealed: Array<{ id: string; value: string }> = [];
  for (const loc of SEALED_LOCATIONS) {
    if (!out.tables[loc.table]?.columns.includes(loc.column)) continue;
    const { rows } = await db.query(`SELECT ${loc.key}::text AS id, ${loc.column} AS v FROM public.${loc.table} WHERE ${loc.where} ORDER BY 1`);
    for (const r of rows) sealed.push({ id: `${loc.table}:${r.id}`, value: String(r.v) });
  }
  out.orphans = {};
  for (const rel of LOGICAL_RELATIONS) {
    if (!out.tables[rel.child]?.columns.includes(rel.column) || !out.tables[rel.parent]?.columns.includes(rel.key)) continue;
    const { rows } = await db.query(`SELECT count(*)::int AS n FROM public.${ident(rel.child)} c WHERE c.${ident(rel.column)} IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.${ident(rel.parent)} p WHERE p.${ident(rel.key)}::text = c.${ident(rel.column)}::text)`);
    out.orphans[rel.name] = Number(rows[0].n);
  }
  out.encryptedSettings = {
    total: sealed.length,
    readable: opts.canUnseal ? sealed.filter((x) => opts.canUnseal!(x.value)).length : null,
    keys: sealed.map((x) => x.id),
    ...(opts.canUnseal ? { readableKeys: sealed.filter((x) => opts.canUnseal!(x.value)).map((x) => x.id) } : {}),
  };
  return out;
}

export interface Comparison {
  ok: boolean;
  problems: string[];
  notes: string[];
}

/**
 * Compare a later inventory with an earlier one. `expected` names tables
 * whose rows may legitimately change (a documented data migration), and
 * tables that may legitimately appear. Everything else must be preserved:
 * every earlier table still there with the same rows (over its earlier
 * columns), every identifier still present, attachments and encrypted
 * settings intact, sequences not moved backwards.
 */
/**
 * The ops tooling's own journals: the backup writes its run row around the
 * snapshot (started before the inventory, finished after) and a release
 * records itself; the data-protection catalog and its events gain the new
 * backup's entry after the snapshot. Their rows may only grow; earlier rows
 * must stay exactly as they were.
 */
export const OPS_JOURNALS = new Set(["backup_runs", "release_runs", "backup_catalog", "protection_events"]);

export interface CompareOptions {
  /**
   * "exact": a restore or a frozen live database against the backup — nothing
   * may differ (the ops journals may only gain rows). "migration" (default):
   * before and after a migration — approved changes only.
   */
  mode?: "exact" | "migration";
}

/** Rows keyed by primary key: which before-rows are missing or changed after, and how many rows are new. */
export function rowDiff(before: Record<string, string>, after: Record<string, string>): { missing: string[]; changed: string[]; extra: number } {
  const missing: string[] = [];
  const changed: string[] = [];
  for (const [k, h] of Object.entries(before)) {
    const x = after[k];
    if (x === undefined) missing.push(k);
    else if (x !== h) changed.push(k);
  }
  const extra = Object.keys(after).filter((k) => !(k in before)).length;
  return { missing, changed, extra };
}

export function compareInventories(before: Inventory, after: Inventory, expected: { changes?: ExpectedChange[] } = {}, opts: CompareOptions = {}): Comparison {
  const problems: string[] = [];
  const notes: string[] = [];
  const exact = opts.mode === "exact";
  const changes = new Map((exact ? [] : expected.changes ?? []).map((c) => [c.table, c]));
  const applied = after.migrations.names.filter((n) => !before.migrations.names.includes(n)).length;
  const strict = (before.version ?? 0) >= 3;
  const sample = (keys: string[]) => keys.slice(0, 3).join(", ") + (keys.length > 3 ? "…" : "");
  for (const [table, b] of Object.entries(before.tables)) {
    const a = after.tables[table];
    if (!a) {
      problems.push(`table ${table} is gone`);
      continue;
    }
    const lost = b.columns.filter((c) => !a.columns.includes(c));
    if (lost.length) problems.push(`table ${table} lost column(s): ${lost.join(", ")}`);
    const added = a.columns.filter((c) => !b.columns.includes(c));
    if (added.length) notes.push(`table ${table} gained column(s): ${added.join(", ")}`);
    const exp = changes.get(table);
    const journal = OPS_JOURNALS.has(table);
    // Rows: the same unless an approved change says how they may move. Journals and the migration history only grow.
    const rule = journal ? "grow" : table === "schema_migrations" ? (exact ? "same" : { delta: applied }) : exp?.rows ?? "same";
    if (rule === "same" && a.rows !== b.rows) problems.push(`table ${table}: ${b.rows} rows before, ${a.rows} after`);
    else if (rule === "grow" && a.rows < b.rows) problems.push(`table ${table}: rows fell from ${b.rows} to ${a.rows} (only growth is allowed)`);
    else if (typeof rule === "object" && a.rows - b.rows !== rule.delta) problems.push(`table ${table}: ${a.rows - b.rows >= 0 ? "+" : ""}${a.rows - b.rows} rows, the approved change was ${rule.delta >= 0 ? "+" : ""}${rule.delta}`);
    else if (exp && rule !== "same") notes.push(`table ${table}: rows ${b.rows} → ${a.rows} (approved: ${exp.reason})`);
    const mayChange = new Set(exp?.columns ?? (table === "schema_migrations" && !exact ? ["checksum", "duration_ms", "applied_by"] : []));
    // Row by row (inventory version 3): every existing row must still be there and identical (after any approved transformation).
    if (b.rowHashes && a.rowHashes) {
      const d = rowDiff(b.rowHashes, a.rowHashes);
      if (d.missing.length) problems.push(`table ${table}: ${d.missing.length} existing row(s) missing (${sample(d.missing)})`);
      if (d.changed.length) {
        const cols = b.columnFingerprints && a.columnFingerprints ? b.fingerprintColumns.filter((c) => b.columnFingerprints![c] !== a.columnFingerprints![c]) : [];
        const onlyApproved = cols.length > 0 && cols.every((c) => mayChange.has(c));
        if (onlyApproved) notes.push(`table ${table}: ${d.changed.length} row(s) changed only in approved column(s) ${cols.join(", ")}${exp ? ` (${exp.reason})` : ""}`);
        else problems.push(`table ${table}: ${d.changed.length} existing row(s) changed (${sample(d.changed)})${cols.length ? ` in column(s) ${cols.join(", ")}` : ""}`);
      }
      if (d.extra && rule === "same") problems.push(`table ${table}: ${d.extra} row(s) that weren't there before`);
      continue;
    }
    if (b.multiset && a.multiset) {
      const have = new Map<string, number>();
      for (const h of a.multiset) have.set(h, (have.get(h) ?? 0) + 1);
      let missing = 0;
      for (const h of b.multiset) { const n = have.get(h) ?? 0; if (n) have.set(h, n - 1); else missing++; }
      if (missing) problems.push(`table ${table}: ${missing} existing row(s) missing or changed (no primary key: compared as a multiset)`);
      continue;
    }
    if (strict && b.rows > 0) {
      problems.push(`table ${table}: rows can't be checked one by one (the later inventory has no row hashes)`);
      continue;
    }
    // Earlier inventories (before version 3): column fingerprints over the whole table.
    if (journal) continue;
    if (rule !== "same" && a.rows !== b.rows) {
      notes.push(`table ${table}: content not compared column by column (its row count changed as approved); identifiers below still checked`);
    } else if (b.columnFingerprints && a.columnFingerprints) {
      const changed = b.columns.filter((c) => a.columns.includes(c) && !mayChange.has(c) && b.columnFingerprints![c] !== a.columnFingerprints![c]);
      if (changed.length) problems.push(`table ${table}: content changed in column(s) ${changed.join(", ")}`);
      const approved = [...mayChange].filter((c) => b.columnFingerprints![c] !== undefined && b.columnFingerprints![c] !== a.columnFingerprints![c]);
      if (approved.length && exp) notes.push(`table ${table}: ${approved.join(", ")} changed (approved: ${exp.reason})`);
    } else if (a.fingerprintColumns.join(",") === b.fingerprintColumns.join(",")) {
      if (a.fingerprint !== b.fingerprint && !mayChange.size) problems.push(`table ${table}: content changed (fingerprint over its earlier columns differs)`);
    } else {
      problems.push(`table ${table}: content can't be compared (the fingerprints cover different columns: take the later inventory with --columns-from the earlier one)`);
    }
  }
  for (const table of Object.keys(after.tables)) if (!before.tables[table]) notes.push(`new table ${table} (${after.tables[table]!.rows} rows)`);
  for (const [key, ids] of Object.entries(before.identifiers)) {
    const now = after.identifiers[key];
    if (!now) { problems.push(`identifiers of ${key} weren't inventoried after`); continue; }
    const have = new Set(now);
    const missing = ids.filter((id) => !have.has(id));
    if (missing.length) problems.push(`${missing.length} identifier(s) of ${key} missing after (first: ${missing.slice(0, 3).join(", ")})`);
  }
  if (after.attachments.count !== before.attachments.count || after.attachments.fingerprint !== before.attachments.fingerprint) problems.push("attachments differ (count or bytes)");
  const lostKeys = before.encryptedSettings.keys.filter((k) => !after.encryptedSettings.keys.includes(k));
  if (before.encryptedSettings.readableKeys && after.encryptedSettings.readableKeys) {
    const unreadable = before.encryptedSettings.readableKeys.filter((k) => !after.encryptedSettings.readableKeys!.includes(k));
    if (unreadable.length) problems.push(`encrypted value(s) no longer open: ${unreadable.join(", ")}`);
  }
  if (lostKeys.length) problems.push(`encrypted settings missing: ${lostKeys.join(", ")}`);
  if (before.encryptedSettings.total > 0 && (before.encryptedSettings.readable === null || after.encryptedSettings.readable === null)) {
    problems.push("encrypted settings couldn't be verified (take both inventories with the key available, so each value is opened)");
  } else if (before.encryptedSettings.readable !== null && after.encryptedSettings.readable !== null && after.encryptedSettings.readable < before.encryptedSettings.readable) {
    problems.push(`encrypted settings readable: ${before.encryptedSettings.readable} before, ${after.encryptedSettings.readable} after`);
  }
  for (const [seq, v] of Object.entries(before.sequences)) {
    if (!(seq in after.sequences)) { problems.push(`sequence ${seq} is gone`); continue; }
    const w = after.sequences[seq];
    if (v !== null && w !== undefined && w !== null && w < v) problems.push(`sequence ${seq} moved backwards (${v} → ${w})`);
    if (v !== null && w === null) problems.push(`sequence ${seq} was reset`);
  }
  for (const [rel, n] of Object.entries(before.orphans ?? {})) {
    const m = after.orphans?.[rel];
    if (m === undefined) problems.push(`relationship ${rel} wasn't inventoried after`);
    else if (m > n) problems.push(`relationship ${rel}: ${m - n} more row(s) point at nothing`);
  }
  const missingMigrations = before.migrations.names.filter((n) => !after.migrations.names.includes(n));
  if (missingMigrations.length) problems.push(`migration records missing: ${missingMigrations.join(", ")}`);
  const newMigrations = after.migrations.names.filter((n) => !before.migrations.names.includes(n));
  if (newMigrations.length) notes.push(`migrations applied: ${newMigrations.join(", ")}`);
  const lostConstraints = before.constraints.filter((c) => !after.constraints.includes(c));
  // A constraint an applied migration deliberately widened (named in an approved change) is a note; any other is a problem.
  for (const c of lostConstraints) {
    const table = c.split(" ")[0] ?? "";
    const name = c.split(" ")[1] ?? "";
    const ch = changes.get(table);
    if (ch && ((ch.constraints ?? []).includes(name) || (!ch.constraints && (ch.columns ?? []).some((col) => c.includes(col))))) notes.push(`constraint changed as approved: ${c}`);
    else problems.push(`constraint gone or changed: ${c}`);
  }
  const lostIndexes = before.indexes.filter((i) => !after.indexes.includes(i));
  if (lostIndexes.length) problems.push(`${lostIndexes.length} index definition(s) gone or changed (first: ${lostIndexes[0]})`);
  return { ok: problems.length === 0, problems, notes };
}
