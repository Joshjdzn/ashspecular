/**
 * Ecosystem Bridge message contracts — PROVISIONAL. No common specification
 * from Ash HQ or Entertainment OS was available, so these are Specular HQ's
 * proposal (protocol "specular-bridge/provisional-0"), to be replaced by the
 * agreed one. They are validated strictly at the boundary: unknown fields are
 * rejected, and anything that looks like private personal data (health,
 * finances, relationships, journal, messages, reasons for absence) is refused
 * even if a schema change would otherwise let it through.
 */
import { z } from "zod";

export const PROTOCOL = "specular-bridge/provisional-1";
/** Protocols this side accepts (provisional-0 had no revisions: refused since S02-F08). */
export const ACCEPTED_PROTOCOLS = [PROTOCOL] as const;
export const PEERS = ["ash-hq", "entertainment-os"] as const;
export type Peer = (typeof PEERS)[number];

/** Scopes a connection can be granted; each is one direction and one data category. */
export const SCOPES = {
  "ash-hq": [
    { id: "out:finance.summary", label: "Business revenue and profit totals (monthly)", direction: "out" },
    { id: "out:owner.deadlines", label: "Your deadlines (no unreleased titles)", direction: "out" },
    { id: "out:owner.commitments", label: "Your production commitments (counts)", direction: "out" },
    { id: "out:vo.workload", label: "Voiceover workload (counts per narrator, no contact details)", direction: "out" },
    { id: "out:alerts", label: "Operational alerts (counts and short text)", direction: "out" },
    { id: "out:milestones", label: "Business milestones", direction: "out" },
    { id: "out:vacation.coverage", label: "Vacation coverage status", direction: "out" },
    { id: "out:voice.summaries", label: "Approved decisions and project updates from your voice notes (titles only; no people, money or transcripts)", direction: "out" },
    { id: "out:backup.health", label: "Backup health (times and pass/fail only; never data or backup files)", direction: "out" },
    { id: "in:availability", label: "Approved availability windows (dates only, no reasons)", direction: "in" },
    { id: "in:goals", label: "Explicitly selected business goals", direction: "in" },
  ],
  "entertainment-os": [
    { id: "in:research", label: "Franchise research, releases and topic opportunities (as suggestions)", direction: "in" },
    { id: "out:coverage", label: "What Specular has already published (public titles)", direction: "out" },
  ],
} as const satisfies Record<Peer, ReadonlyArray<{ id: string; label: string; direction: "in" | "out" }>>;
export type ScopeId = (typeof SCOPES)[Peer][number]["id"];

const isoDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const isoTime = z.string().datetime({ offset: true });
const id = z.string().min(1).max(120).regex(/^[A-Za-z0-9._:-]+$/);

export const Envelope = z.object({
  protocol: z.literal(PROTOCOL),
  messageId: id,
  kind: z.string().min(1).max(60),
  occurredAt: isoTime,
  sentAt: isoTime,
  /**
   * The record's revision at the source: a positive integer that only goes up
   * for the same (kind, externalId). Ordering, staleness and deletes are
   * decided by it — never by when Specular HQ received something (S02-F08).
   */
  revision: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  payload: z.unknown(),
}).strict();

/** A deletion: only the id crosses; the record becomes a tombstone that no older revision can bring back. */
const Deletion = z.object({ externalId: id, deleted: z.literal(true) }).strict();

export const AvailabilityWindow = z.object({
  externalId: id,
  kind: z.enum(["time_off", "unavailable", "working_hours"]),
  startsOn: isoDay,
  endsOn: isoDay,
  startTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).optional(),
  endTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).optional(),
  confidence: z.enum(["confirmed", "tentative"]).default("confirmed"),
}).strict().refine((w) => w.endsOn >= w.startsOn, { message: "endsOn before startsOn" });

export const ResearchItem = z.object({
  externalId: id,
  kind: z.enum(["franchise", "release", "topic", "observation"]),
  title: z.string().min(1).max(200),
  body: z.string().max(2000).default(""),
  sourceUrl: z.string().url().max(500).optional(),
}).strict();

/** Field-level authority: the fields each inbound kind may set in Specular HQ (anything else is refused by the strict schemas). */
export const AUTHORITY: Record<string, string[]> = {
  "availability.window": ["kind", "startsOn", "endsOn", "startTime", "endTime", "confidence"],
  "research.item": ["kind", "title", "body", "sourceUrl"],
};

/** Inbound kinds, the scope each needs, and its payload schema. */
export const INBOUND: Record<string, { scope: ScopeId; schema: z.ZodType }> = {
  "availability.window": { scope: "in:availability", schema: z.union([Deletion, AvailabilityWindow]) },
  "research.item": { scope: "in:research", schema: z.union([Deletion, ResearchItem]) },
};

/** Keys that must never cross into Specular HQ, at any depth. */
const FORBIDDEN = /(health|medical|diagnos|symptom|medication|therapy|pregnan|salary|bank|account_?number|income|net_?worth|debt|relationship|partner|spouse|dating|journal|diary|mood|message_?body|private_?message|reason|why|note_?private|document|passport|ssn)/i;

export function forbiddenFields(v: unknown, path = ""): string[] {
  if (!v || typeof v !== "object") return [];
  const out: string[] = [];
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    const p = path ? `${path}.${k}` : k;
    if (FORBIDDEN.test(k)) out.push(p);
    out.push(...forbiddenFields(val, p));
  }
  return out;
}
