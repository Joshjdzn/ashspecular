/**
 * The release-specific preservation manifest (Sprint 02 release gate).
 *
 * `npm run ops -- gate` writes one after it has, for THIS release:
 *   - restored a fresh backup of the production database into a new database
 *     and verified it table by table (the rehearsal),
 *   - applied the pending migrations to that copy and checked the result
 *     against the backup's inventory and the approved expected
 *     transformations,
 * and it records exactly what that evidence is about: the database's
 * identity, the pending migrations with their checksums, the target commit,
 * the backup's checksum and inventory, and when.
 *
 * `npm run ops -- release` migrates production only with a manifest that
 * still matches: same database, same pending migrations byte for byte, same
 * commit, fresh enough, and both checks passed. Evidence from another
 * database, another migration sequence or last week can't authorise a release.
 */
import { createHash } from "node:crypto";

export const MANIFEST_VERSION = 2;
export const MAX_MANIFEST_AGE_HOURS = 24;

export interface PreservationManifest {
  version: number;
  createdAt: string;
  operator: string;
  database: { identity: string; name: string };
  targetCommit: string | null;
  pending: Array<{ name: string; checksum: string }>;
  /** The backup, bound to the database it came from and that database's migration history when it was taken (S03-F01). */
  backup: { file: string; sha256: string; inventorySha256: string; schemaLast: string | null; sourceIdentity: string; historySha256: string };
  rehearsal: {
    restoredVerified: boolean; migratedPreserved: boolean; at: string; problems: string[]; notes: number;
    /** The migrations the copy actually ran are exactly production's pending ones, byte for byte. */
    pendingMatched: boolean;
  };
  expected: { sha256: string; changes: number };
  /** sha256 over everything above: changing any field invalidates it. */
  sha256: string;
}

const canonical = (v: unknown): string =>
  Array.isArray(v) ? `[${v.map(canonical).join(",")}]` : v && typeof v === "object" ? `{${Object.keys(v as object).sort().map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`).join(",")}}` : JSON.stringify(v);

export const manifestSha = (m: Omit<PreservationManifest, "sha256">) => createHash("sha256").update(canonical(m)).digest("hex");

export function sealManifest(m: Omit<PreservationManifest, "sha256" | "version">): PreservationManifest {
  const body = { ...m, version: MANIFEST_VERSION };
  return { ...body, sha256: manifestSha(body) };
}

/** Why this manifest can't authorise migrating this database now, or [] when it can. */
export function manifestProblems(m: PreservationManifest, live: { identity: string; pending: Array<{ name: string; checksum: string }>; commit: string | null; historySha256?: string; now?: Date; maxAgeHours?: number }): string[] {
  const problems: string[] = [];
  const { sha256, ...body } = m;
  if (m.version !== MANIFEST_VERSION) problems.push(`manifest version ${m.version} isn't ${MANIFEST_VERSION}`);
  if (manifestSha(body) !== sha256) problems.push("the manifest was edited after it was written (its checksum doesn't match)");
  if (m.database.identity !== live.identity) problems.push("the manifest is for a different database (identity differs): take a new backup and rehearse this one");
  const want = live.pending.map((p) => `${p.name}:${p.checksum}`).join(",");
  const got = m.pending.map((p) => `${p.name}:${p.checksum}`).join(",");
  if (!live.pending.length) problems.push("there's nothing to migrate");
  else if (want !== got) problems.push(`the pending migrations differ from the rehearsed ones (rehearsed: ${m.pending.map((p) => p.name).join(", ") || "none"}; now: ${live.pending.map((p) => p.name).join(", ")})`);
  if (live.commit && m.targetCommit && live.commit !== m.targetCommit) problems.push(`the manifest was made for commit ${m.targetCommit.slice(0, 12)}, this code is ${live.commit.slice(0, 12)}`);
  if (!m.targetCommit || !live.commit) problems.push("the target commit isn't known (set GIT_COMMIT, or run from a git checkout)");
  if (m.version === MANIFEST_VERSION) {
    if (m.backup.sourceIdentity !== live.identity) problems.push("the backup was taken from a different database than this one");
    if (live.historySha256 !== undefined && m.backup.historySha256 !== live.historySha256) problems.push("this database's migration history changed since the backup (applied migrations or their checksums differ)");
    if (!m.rehearsal.pendingMatched) problems.push("the migrations the rehearsal ran aren't exactly this database's pending ones");
    if (!m.expected.sha256 || m.expected.sha256 === "none") problems.push("no approved-transformations file was rehearsed (pass --expect, even one with no changes)");
  }
  if (!m.rehearsal.restoredVerified) problems.push("the backup's restore rehearsal wasn't VERIFIED");
  if (!m.rehearsal.migratedPreserved) problems.push("the migrated rehearsal copy wasn't PRESERVED against the backup's inventory");
  const age = ((live.now ?? new Date()).getTime() - Date.parse(m.createdAt)) / 3_600_000;
  const max = live.maxAgeHours ?? MAX_MANIFEST_AGE_HOURS;
  if (!(age >= 0 && age <= max)) problems.push(`the manifest is ${Number.isFinite(age) ? `${Math.round(age)} hours` : "of unknown"} old (at most ${max}): the database may have changed since the backup`);
  return problems;
}

/** The migration history as one hash (names and checksums in order): a backup and a release must see the same one. */
export const historySha = (applied: Array<{ name: string; checksum: string | null }>) =>
  createHash("sha256").update(applied.map((a) => `${a.name}:${a.checksum ?? ""}`).join("\n")).digest("hex");

/** Why an approved-transformations file isn't usable, or [] (S03-F01: it's checked even when it says "no changes"). */
export function expectedProblems(raw: unknown, transforms: readonly string[]): string[] {
  const out: string[] = [];
  const o = raw as { changes?: unknown };
  if (!o || typeof o !== "object" || !Array.isArray(o.changes)) return ["the approved-transformations file needs a \"changes\" list (empty when none are approved)"];
  for (const [i, c] of (o.changes as Array<Record<string, unknown>>).entries()) {
    const at = `change ${i + 1}`;
    if (!c || typeof c !== "object") { out.push(`${at}: not an object`); continue; }
    if (typeof c.table !== "string" || !/^[a-z_][a-z0-9_]*$/.test(c.table)) out.push(`${at}: needs a table name`);
    if (typeof c.reason !== "string" || c.reason.trim().length < 10) out.push(`${at}: needs a reason (why this change is approved)`);
    if (c.rows !== undefined && c.rows !== "same" && c.rows !== "grow" && !(c.rows && typeof c.rows === "object" && Number.isInteger((c.rows as { delta?: unknown }).delta))) out.push(`${at}: rows must be "same", "grow" or {"delta": n}`);
    if (c.transforms !== undefined) for (const [col, name] of Object.entries(c.transforms as Record<string, unknown>)) if (!transforms.includes(String(name))) out.push(`${at}: unknown transformation ${String(name)} for ${col}`);
    for (const k of Object.keys(c)) if (!["table", "rows", "columns", "transforms", "constraints", "reason"].includes(k)) out.push(`${at}: unknown field ${k}`);
  }
  return out;
}
