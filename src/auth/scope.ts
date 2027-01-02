/**
 * Data scope, enforced on the server (S02-F01). Permissions say what kind of
 * page someone may use; scope says which channels' data they may see there.
 *
 * Channel scope is explicit (S02-F03): "all", a set of channels, or none.
 * A department (category) grant expands to that category's channels.
 *
 * Deny by default: an account limited to some channels may use only the
 * routes listed in SCOPED_ROUTES, each written to filter by scope in its
 * queries. Every other route — anything that shows or changes data across
 * channels (the calendar, the dashboard, Finance, bulk tools…) — refuses them
 * outright, so nothing is loaded and then hidden. Where a scoped route names
 * an entity (a record, a Short, a publication match), the entity's channel is
 * checked here, before the handler runs, for reads and writes alike.
 */
import type pg from "pg";
import { CHANNELS } from "../catalog.js";
import type { Principal } from "./permissions.js";

export type ChannelScope = { kind: "all" } | { kind: "some"; channels: ReadonlySet<string> };

export function channelScope(p: Pick<Principal, "channels"> | null | undefined): ChannelScope {
  if (!p || p.channels === null) return { kind: "all" };
  return { kind: "some", channels: new Set(p.channels) };
}

export const seesChannel = (scope: ChannelScope, channel: string | null | undefined) =>
  scope.kind === "all" || (channel != null && scope.channels.has(channel));

/** The channels someone may see out of a list (all of them for an unrestricted account). */
export const visibleChannels = (scope: ChannelScope, all: string[]) => (scope.kind === "all" ? all : all.filter((c) => scope.channels.has(c)));

/** SQL helper: `AND <col> = ANY($n)` for a scoped account, nothing for an unrestricted one. Pushes the parameter. */
export function scopeClause(scope: ChannelScope, column: string, params: unknown[]): string {
  if (scope.kind === "all") return "";
  params.push([...scope.channels]);
  return ` AND ${column} = ANY($${params.length}::text[])`;
}

/** Channels and departments (categories) an account is limited to → its channel list; null = all. Empty = none. */
export function expandScope(channels: string[] | null, departments: string[] | null): string[] | null {
  if (channels === null && departments === null) return null;
  const out = new Set(channels ?? []);
  for (const d of departments ?? []) for (const c of CHANNELS) if (c.category === d) out.add(c.name);
  return [...out];
}

type Entity = "record" | "short" | "publication" | "deliverable" | "extension" | "batch";
interface ScopedRoute {
  test: RegExp;
  methods: Array<"GET" | "POST">;
  /** The route's :id names this kind of entity, whose channel must be in scope. */
  entity?: Entity;
}

/** The routes a channel-limited account may use. Each filters its own lists by scope. */
export const SCOPED_ROUTES: ScopedRoute[] = [
  // Specific before general: the contractor's deliverable routes carry an entity check the broad /me rule would skip (S03-F06).
  { test: /^\/me\/deliverables\/(\d+)(\/|$)/, methods: ["GET", "POST"], entity: "deliverable" },
  { test: /^\/me\/reviews\/(\d+)(\/|$)/, methods: ["GET", "POST"], entity: "deliverable" },
  { test: /^\/(me|me\/invoices|me\/availability(\/\d+\/remove)?|account(\/.*)?|logout|whats-new)$/, methods: ["GET", "POST"] },
  { test: /^\/production\/deliverables$/, methods: ["GET"] },
  { test: /^\/production\/schedule$/, methods: ["GET"] },
  { test: /^\/production\/deliverables\/(\d+)(\/(move|review|assign)(\/.*)?)?$/, methods: ["GET", "POST"], entity: "deliverable" },
  { test: /^\/production\/deliverables\/extensions\/(\d+)\/decide$/, methods: ["POST"], entity: "extension" },
  { test: /^\/production\/shorts\/batches$/, methods: ["POST"] },
  { test: /^\/production\/shorts\/batches\/(\d+)\/state$/, methods: ["POST"], entity: "batch" },
  { test: /^\/production\/shorts\/(\d+)\/batch$/, methods: ["POST"], entity: "short" },
  { test: /^\/production\/control$/, methods: ["GET"] },
  { test: /^\/production\/video\/(\d+)(\/(stage|review|deliverable|deliverables\/setup))?$/, methods: ["GET", "POST"], entity: "record" },
  { test: /^\/production\/shorts$/, methods: ["GET", "POST"] },
  { test: /^\/production\/shorts\/(\d+)\/state$/, methods: ["POST"], entity: "short" },
  { test: /^\/r\/(\d+)(\/[a-z]+)?$/, methods: ["GET", "POST"], entity: "record" },
  { test: /^\/assign-video\/(\d+)$/, methods: ["POST"], entity: "record" },
  { test: /^\/people$/, methods: ["GET"] },
  { test: /^\/search$/, methods: ["GET"] },
  // Team: knowledge only for limited accounts (routes/team.ts hides the other tabs and refuses their actions).
  { test: /^\/team$/, methods: ["GET"] },
  { test: /^\/team\/knowledge\/(\d+)\/ack$/, methods: ["POST"] },
  { test: /^\/inbox(\/[A-Za-z0-9_-]{24}\/(done|snooze|clear))?$/, methods: ["GET", "POST"] },
  { test: /^\/assistant$/, methods: ["GET", "POST"] },
];

export function scopedRoute(method: string, path: string): ScopedRoute | null {
  const m = method === "HEAD" ? "GET" : (method as "GET" | "POST");
  return SCOPED_ROUTES.find((r) => r.methods.includes(m) && r.test.test(path)) ?? null;
}

const ENTITY_SQL: Record<Entity, string> = {
  record: "SELECT channel FROM records WHERE id = $1",
  short: "SELECT channel FROM short_items WHERE id = $1",
  publication: "SELECT r.channel FROM publication_matches m JOIN records r ON r.id = m.record_id WHERE m.id = $1",
  deliverable: "SELECT channel FROM deliverables WHERE id = $1",
  extension: "SELECT d.channel FROM deliverable_extensions x JOIN deliverables d ON d.id = x.deliverable_id WHERE x.id = $1",
  batch: "SELECT channel FROM short_batches WHERE id = $1",
};

/**
 * Whether a channel-limited account may use this request. Returns null when
 * allowed, else a reason. Unrestricted accounts always pass (their permission
 * check already ran).
 */
export async function scopeRefusal(db: Pick<pg.Pool, "query">, p: Principal, method: string, path: string): Promise<string | null> {
  const scope = channelScope(p);
  if (scope.kind === "all") return null;
  const route = scopedRoute(method, path);
  if (!route) return "This page covers every channel, and your access is limited to some channels.";
  if (!route.entity) return null;
  const id = Number(route.test.exec(path)?.[1]);
  if (!Number.isSafeInteger(id)) return "Not found.";
  const { rows } = await db.query(ENTITY_SQL[route.entity], [id]);
  if (!rows[0]) return null; // the route itself answers 404
  return seesChannel(scope, rows[0].channel ?? null) ? null : "That's on a channel you don't have access to.";
}
