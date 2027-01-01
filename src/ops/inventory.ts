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
}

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
  encryptedSettings: { total: number; readable: number | null; keys: string[] };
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

export interface InventoryOptions {
  /** Fingerprint only these columns per table (legacy columns from an earlier inventory). */
  columnsFrom?: Inventory;
  /** Try to decrypt each sealed setting; returns whether it opened. */
  canUnseal?: (sealed: string) => boolean;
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
  };
  for (const r of tables) {
    const table = String(r.table_name);
    const columns = await columnsOf(db, table);
    const legacy = opts.columnsFrom?.tables[table]?.columns;
    const fpCols = legacy ? legacy.filter((c) => columns.includes(c)) : columns;
    const count = await db.query(`SELECT count(*)::bigint AS n FROM public.${ident(table)}`);
    out.tables[table] = { columns, rows: Number(count.rows[0].n), fingerprint: await tableFingerprint(db, table, fpCols), fingerprintColumns: fpCols };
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
    if (!out.tables[loc.table]) continue;
    const { rows } = await db.query(`SELECT ${loc.key}::text AS id, ${loc.column} AS v FROM public.${loc.table} WHERE ${loc.where} ORDER BY 1`);
    for (const r of rows) sealed.push({ id: `${loc.table}:${r.id}`, value: String(r.v) });
  }
  out.encryptedSettings = {
    total: sealed.length,
    readable: opts.canUnseal ? sealed.filter((x) => opts.canUnseal!(x.value)).length : null,
    keys: sealed.map((x) => x.id),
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
export function compareInventories(before: Inventory, after: Inventory, expected: { changedTables?: string[]; reason?: Record<string, string> } = {}): Comparison {
  const problems: string[] = [];
  const notes: string[] = [];
  const changed = new Set(expected.changedTables ?? []);
  const applied = after.migrations.names.filter((n) => !before.migrations.names.includes(n)).length;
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
    if (changed.has(table)) {
      notes.push(`table ${table}: rows ${b.rows} → ${a.rows} (expected change${expected.reason?.[table] ? `: ${expected.reason[table]}` : ""})`);
      continue;
    }
    // The migration history grows by exactly the migrations applied, and its rows gain checksums: expected, not a loss.
    if (table === "schema_migrations" && a.rows === b.rows + applied && before.migrations.names.every((n) => after.migrations.names.includes(n))) continue;
    if (a.rows !== b.rows) problems.push(`table ${table}: ${b.rows} rows before, ${a.rows} after`);
    else if (a.fingerprintColumns.join(",") === b.fingerprintColumns.join(",") && a.fingerprint !== b.fingerprint) problems.push(`table ${table}: content changed (fingerprint over its earlier columns differs)`);
  }
  for (const table of Object.keys(after.tables)) if (!before.tables[table]) notes.push(`new table ${table} (${after.tables[table]!.rows} rows)`);
  for (const [key, ids] of Object.entries(before.identifiers)) {
    const now = new Set(after.identifiers[key] ?? []);
    const missing = ids.filter((id) => !now.has(id));
    if (missing.length) problems.push(`${missing.length} identifier(s) of ${key} missing after (first: ${missing.slice(0, 3).join(", ")})`);
  }
  if (after.attachments.count !== before.attachments.count || after.attachments.fingerprint !== before.attachments.fingerprint) problems.push("attachments differ (count or bytes)");
  const lostKeys = before.encryptedSettings.keys.filter((k) => !after.encryptedSettings.keys.includes(k));
  if (lostKeys.length) problems.push(`encrypted settings missing: ${lostKeys.join(", ")}`);
  if (before.encryptedSettings.readable !== null && after.encryptedSettings.readable !== null && after.encryptedSettings.readable < before.encryptedSettings.readable) {
    problems.push(`encrypted settings readable: ${before.encryptedSettings.readable} before, ${after.encryptedSettings.readable} after`);
  }
  for (const [seq, v] of Object.entries(before.sequences)) {
    const w = after.sequences[seq];
    if (v !== null && w !== undefined && w !== null && w < v) problems.push(`sequence ${seq} moved backwards (${v} → ${w})`);
  }
  const missingMigrations = before.migrations.names.filter((n) => !after.migrations.names.includes(n));
  if (missingMigrations.length) problems.push(`migration records missing: ${missingMigrations.join(", ")}`);
  const newMigrations = after.migrations.names.filter((n) => !before.migrations.names.includes(n));
  if (newMigrations.length) notes.push(`migrations applied: ${newMigrations.join(", ")}`);
  const lostConstraints = before.constraints.filter((c) => !after.constraints.includes(c));
  if (lostConstraints.length) problems.push(`${lostConstraints.length} constraint(s) gone or changed (first: ${lostConstraints[0]})`);
  const lostIndexes = before.indexes.filter((i) => !after.indexes.includes(i));
  if (lostIndexes.length) notes.push(`${lostIndexes.length} index definition(s) changed (first: ${lostIndexes[0]})`);
  return { ok: problems.length === 0, problems, notes };
}
