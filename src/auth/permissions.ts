/**
 * What each person may do, decided on the server for every request.
 *
 * Permissions are capability strings. A role is a PRESET of them (a starting
 * point, not an org chart); each account's grants and denies adjust it, and
 * `channels` (null = all) limits production access to some channels. The
 * owner has everything and can't be restricted.
 *
 * Every route is mapped to one policy by ROUTE_RULES (first match wins):
 * a permission, "self" (anyone signed in; the handler checks finer rights),
 * or "public" (reachable signed out, each with its own check, written
 * beside it). A route no rule names is DENIED (S03-F05), and a test fails
 * the build for any registered route without an explicit rule. Hidden links
 * are never the control: the check runs in the request hook, before the handler.
 */

import { currentContext } from "../context.js";
import { expandScope } from "./scope.js";

export const PERMISSIONS = [
  "production.view", "production.edit", "production.schedule", "publications.review",
  "narration.manage", "uploads.view", "analytics.view", "storylab.use", "ideas.use", "competitors.view",
  "tasks.use", "revisions.use", "scripts.use",
  "finance.view", "finance.edit",
  "people.view", "people.manage",
  "settings.manage", "security.manage", "audit.view", "automation.manage", "integrations.manage",
  "ecosystem.manage", "data.recovery", "calendar.feed",
  "assignments.own",
  // Sprint 03: authority split out of production.edit / finance.edit / people.manage (S03-F05).
  "production.assign", "review.approve", "invoices.verify", "finance.reconcile", "policies.manage", "cases.view",
  // Data protection: backups, downloads, restore tests and recovery copies. The owner has it; anyone else only by an explicit grant (in no role preset).
  "backups.manage",
  // Voice Intelligence: record spoken updates and review what they propose (each approval still needs that area's permission).
  "voice.use",
] as const;
export type Permission = (typeof PERMISSIONS)[number];

const PRODUCTION: Permission[] = ["production.view", "production.edit", "production.schedule", "publications.review", "narration.manage", "uploads.view", "storylab.use", "ideas.use", "competitors.view", "tasks.use", "revisions.use", "scripts.use"];
/** A general production manager: day-to-day production, not deadlines, approvals, publication sign-off or policies. */
const PRODUCTION_DAILY: Permission[] = ["production.view", "production.edit", "production.assign", "narration.manage", "uploads.view", "storylab.use", "ideas.use", "competitors.view", "tasks.use", "revisions.use", "scripts.use"];
const CONTRACTOR: Permission[] = ["assignments.own"];

export interface RolePreset {
  id: string;
  label: string;
  permissions: Permission[];
  /** Contractor-type roles: their own work only, never the studio's. */
  contractor?: boolean;
}

export const ROLES: RolePreset[] = [
  { id: "owner", label: "Owner", permissions: [...PERMISSIONS] },
  { id: "administrator", label: "Administrator", permissions: PERMISSIONS.filter((p) => !["ecosystem.manage", "data.recovery", "security.manage", "finance.edit", "finance.reconcile", "invoices.verify", "backups.manage"].includes(p)) },
  { id: "department_manager", label: "Department manager", permissions: [...PRODUCTION, "production.assign", "review.approve", "people.view", "analytics.view", "audit.view", "voice.use"] },
  { id: "production_manager", label: "Production manager", permissions: [...PRODUCTION_DAILY, "people.view", "voice.use"] },
  { id: "finance_manager", label: "Finance manager", permissions: ["finance.view", "finance.edit", "invoices.verify", "finance.reconcile", "production.view", "uploads.view", "analytics.view", "people.view"] },
  { id: "editor", label: "Editor", permissions: CONTRACTOR, contractor: true },
  { id: "writer", label: "Writer", permissions: CONTRACTOR, contractor: true },
  { id: "narrator", label: "Narrator", permissions: CONTRACTOR, contractor: true },
  { id: "illustrator", label: "Illustrator", permissions: CONTRACTOR, contractor: true },
  { id: "thumbnail_designer", label: "Thumbnail designer", permissions: CONTRACTOR, contractor: true },
  { id: "qa_reviewer", label: "Quality assurance reviewer", permissions: CONTRACTOR, contractor: true },
  { id: "uploader", label: "Uploader", permissions: [...CONTRACTOR, "uploads.view"], contractor: true },
  { id: "read_only", label: "Read-only", permissions: ["production.view", "uploads.view"] },
  { id: "custom", label: "Custom", permissions: [] },
];

export const roleOf = (id: string) => ROLES.find((r) => r.id === id);

export interface Principal {
  accountId: number | null;
  label: string;
  isOwner: boolean;
  role: string;
  permissions: Set<Permission>;
  /** Production channels this person may see: null = all, [] = none (S02-F03). */
  channels: string[] | null;
  /** The people.id this account is, for "my assignments". */
  personId: number | null;
}

export function principalFor(a: { id: number | null; displayName: string; role: string; isOwner: boolean; grants: string[]; denies: string[]; channels: string[] | null; departments?: string[] | null; personId: number | null }): Principal {
  if (a.isOwner) return { accountId: a.id, label: a.displayName, isOwner: true, role: "owner", permissions: new Set(PERMISSIONS), channels: null, personId: a.personId };
  const base = new Set<Permission>(roleOf(a.role)?.permissions ?? []);
  for (const g of a.grants) if ((PERMISSIONS as readonly string[]).includes(g) && !OWNER_ONLY.has(g as Permission)) base.add(g as Permission);
  for (const d of a.denies) base.delete(d as Permission);
  return { accountId: a.id, label: a.displayName, isOwner: false, role: a.role, permissions: base, channels: expandScope(a.channels, a.departments ?? null), personId: a.personId };
}

/** Never granted to anyone but the owner, whatever the role or grants. */
export const OWNER_ONLY = new Set<Permission>(["ecosystem.manage", "data.recovery", "security.manage"]);

export const can = (p: Principal | null | undefined, perm: Permission) => Boolean(p && p.permissions.has(perm));

/** Whether a principal may see a channel's production records. */
export const canSeeChannel = (p: Principal, channel: string | null) => p.channels === null || (channel !== null && p.channels.includes(channel));

type Method = "GET" | "POST";
export type Policy = Permission | "self" | "public";
interface Rule {
  test: RegExp;
  get?: Policy;
  post?: Policy;
}

/**
 * Route → permission, first match wins. Paths are matched without the query
 * string. Keep the owner-only areas first.
 */
export const ROUTE_RULES: Rule[] = [
  // ── public: reachable signed out, each with its own check ────────────────
  // Health and the Home Screen manifest/icons: no data.
  { test: /^\/(healthz|readyz|manifest\.webmanifest|icon-(192|512)\.png|apple-touch-icon\.png)$/, get: "public" },
  // Signing in, and its second step (only usable with the signed challenge cookie).
  { test: /^\/login(\/mfa)?$/, get: "public", post: "public" },
  // Passkey sign-in: a single-use, expiring server challenge and a registered passkey's signature are the check (rate-limited like passwords).
  { test: /^\/login\/passkey(\/options)?$/, post: "public" },
  // Invitation and reset links: the token in the path is the check (hashed, single-use, expiring).
  { test: /^\/(invite|reset)\/[^/]+$/, get: "public", post: "public" },
  // The calendar feed: its own key in the link is the check (rotatable).
  { test: /^\/calendar\.ics$/, get: "public" },
  // The Ecosystem Bridge inbound endpoint: HMAC-signed, replay-protected, rate-limited, off unless enabled.
  { test: /^\/bridge\/v1\/[^/]+\/inbound$/, post: "public" },

  // ── owner areas ──────────────────────────────────────────────────────────
  { test: /^\/settings\/(security|accounts|sessions|invites|password|sign-out-everywhere)(\/|$)/, get: "security.manage", post: "security.manage" },
  { test: /^\/settings\/ecosystem(\/|$)/, get: "ecosystem.manage", post: "ecosystem.manage" },
  { test: /^\/settings\/data(\/|$)/, get: "backups.manage", post: "backups.manage" },
  // Voice Intelligence: each recording is its author's (the owner sees all); handlers check that, and each approval checks its own permission.
  { test: /^\/voice(\/|$)/, get: "voice.use", post: "voice.use" },
  // Secrets: API keys and spending limits are integration management, not general settings.
  { test: /^\/settings\/(keys|limits|ai)$/, get: "integrations.manage", post: "integrations.manage" },
  { test: /^\/settings\/policies(\/|$)/, get: "production.view", post: "policies.manage" },
  { test: /^\/settings(\/|$)/, get: "settings.manage", post: "settings.manage" },
  { test: /^\/audit(\/|$)/, get: "audit.view", post: "audit.view" },
  { test: /^\/automation(\/|$)/, get: "automation.manage", post: "automation.manage" },
  { test: /^\/integrations(\/|$)/, get: "integrations.manage", post: "integrations.manage" },

  // ── finance ──────────────────────────────────────────────────────────────
  { test: /^\/finance\/invoices\/\d+\/decide$/, post: "invoices.verify" },
  { test: /^\/finance\/invoices\/(\d+\/(paid|adjust|payments\/\d+\/reverse)|window)$/, post: "finance.reconcile" },
  { test: /^\/finance(\/|$)/, get: "finance.view", post: "finance.edit" },

  // ── production ───────────────────────────────────────────────────────────
  // Assigning work: scripts to upload slots, videos to editors, deliverables to people.
  { test: /^\/(assign|assign-video\/\d+)$/, get: "production.assign", post: "production.assign" },
  { test: /^\/production\/(deliverables\/\d+\/assign|video\/\d+\/deliverables?(\/setup)?)$/, post: "production.assign" },
  // Reviews and approvals (the handler also checks the state machine and scope).
  { test: /^\/production\/(deliverables\/\d+\/review|video\/\d+\/review)$/, post: "review.approve" },
  // Running a script review (S03 §10): setting up passes, reviewers and stages, finishing passes, findings. Approval stays review.approve.
  { test: /^\/production\/deliverables\/\d+\/review\/(start|pass\/[A-Za-z](\/done)?|findings(\/\d+\/resolve)?)$/, post: "production.edit" },
  // Deadlines and schedule: moving work, upload days, capacity, the owner's days off.
  { test: /^\/(calendar\/reset|calendar\/even|channel\/[^/]+\/reset)/, get: "production.schedule", post: "production.schedule" },
  { test: /^\/(r\/\d+\/(move|air)|moves\/undo|missed\/\d+\/undo|days-off(\/[^/]+)?|production\/(schedule\/capacity|margin)|production\/deliverables\/extensions\/\d+\/decide)$/, post: "production.schedule" },
  { test: /^\/executive(\/|$)/, get: "production.view", post: "production.edit" },
  { test: /^\/production(\/|$)/, get: "production.view", post: "production.edit" },
  { test: /^\/(titlecheck|queue|late|removed|paused|forgotten|search|whats-new|notifications\.json|calendar(\/[^/]+)?|day\/[^/]+|week(\/[^/]+)?|4day(\/[^/]+)?|channel\/[^/]+|category\/[^/]+|r\/\d+)$/, get: "production.view" },
  { test: /^\/$/, get: "production.view" },
  { test: /^\/(r\/\d+\/[a-z]+|channels\/[a-z]+|gaps\/dismiss)$/, post: "production.edit" },
  // Ash's own workday: My Day, the VO Queue and recording, the timer, recurring batches.
  { test: /^\/(my-day|vo|timer|recurring)(\/|$)/, get: "production.view", post: "production.edit" },
  { test: /^\/network(\/|$)/, get: "analytics.view", post: "settings.manage" },
  { test: /^\/people(\/|$)/, get: "people.view", post: "people.manage" },
  { test: /^\/publications(\/|$)/, get: "publications.review", post: "publications.review" },
  { test: /^\/narration(\/|$)/, get: "narration.manage", post: "narration.manage" },
  { test: /^\/(story-lab|stories)(\/|$)/, get: "storylab.use", post: "storylab.use" },
  { test: /^\/ideas(\/|$)/, get: "ideas.use", post: "ideas.use" },
  { test: /^\/competitors(\/|$)/, get: "competitors.view", post: "competitors.view" },
  { test: /^\/uploads(\/|$)/, get: "uploads.view", post: "production.edit" },
  { test: /^\/tasks(\/|$)/, get: "tasks.use", post: "tasks.use" },
  { test: /^\/(revisions|reviews)(\/|$)/, get: "revisions.use", post: "revisions.use" },
  { test: /^\/scripts(\/|$)/, get: "scripts.use", post: "scripts.use" },
  // Team: everyone signed in can read published policies; each tab and action checks its own permission (routes/team.ts).
  { test: /^\/team(\/|$)/, get: "self", post: "self" },
  // The assistant reads only what the asker can already see (ai/assistant.ts); asking spends a call, so it's a POST.
  { test: /^\/assistant$/, get: "production.view", post: "production.view" },
  // The inbox: marking your own items done or snoozed changes only your view.
  { test: /^\/inbox(\/|$)/, get: "production.view", post: "production.view" },
  // A contractor's own workspace.
  { test: /^\/me(\/|$)/, get: "assignments.own", post: "assignments.own" },
  // Signing out and the personal account page: anyone signed in.
  { test: /^\/(logout|account)(\/|$)/, get: "self", post: "self" },
];

/** The policy a request needs; "deny" when no rule names the route (S03-F05). */
export function permissionFor(method: string, path: string): Policy | "deny" {
  const m: Method = method === "GET" || method === "HEAD" ? "GET" : "POST";
  for (const r of ROUTE_RULES) if (r.test.test(path)) return (m === "GET" ? r.get : r.post) ?? "deny";
  return "deny";
}

export function allowed(p: Principal, method: string, path: string): boolean {
  const need = permissionFor(method, path);
  if (need === "deny") return false;
  return need === "self" || need === "public" || p.permissions.has(need);
}

/** Where a person lands after signing in: their first permitted place. */
export function homeFor(p: Principal): string {
  // A channel-limited account can't open the studio-wide dashboard: Production Control is filtered to its channels.
  if (p.permissions.has("production.view")) return p.channels === null ? "/" : "/production/control";
  if (p.permissions.has("finance.view")) return "/finance";
  if (p.permissions.has("assignments.own")) return "/me";
  return "/account";
}

/** The signed-in person for the current request, if any (set by the server's request hook). */
export function currentPrincipal(): Principal | null {
  return (currentContext().principal as Principal | undefined) ?? null;
}
