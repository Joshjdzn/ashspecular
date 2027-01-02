/**
 * Who is acting, for the audit trail and permission checks, carried through
 * async calls: a signed-in person for a web request, a job's name for
 * background work, "system" otherwise. Set at the edges (the web request
 * hook, the job runner, commands) and read by db/audit.ts.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";

export type ActorType = "human" | "automation" | "integration" | "system";

export interface Actor {
  type: ActorType;
  /** accounts.id for a person; null otherwise. */
  id: number | null;
  label: string;
}

export interface ActingContext {
  actor: Actor;
  correlationId: string;
  source: string;
  /** The signed-in person's permissions (auth/permissions.ts Principal), for pages that adapt to them. */
  principal?: unknown;
  /**
   * Inside a background job: throws unless this run still holds the job's lease (S03-F13).
   * db/pool.ts inTransaction() calls it with the transaction's client right after BEGIN, so every
   * transactional write a stale worker attempts is refused and rolled back.
   */
  fence?: (db: { query: (sql: string, params?: unknown[]) => Promise<unknown> }) => Promise<void>;
}

const store = new AsyncLocalStorage<ActingContext>();

export const SYSTEM: Actor = { type: "system", id: null, label: "system" };

export function currentContext(): ActingContext {
  return store.getStore() ?? { actor: SYSTEM, correlationId: "", source: "" };
}

export function actingAs<T>(actor: Actor, source: string, work: () => T, correlationId: string = randomUUID(), principal?: unknown): T {
  return store.run({ actor, source, correlationId, principal }, work);
}

/** For hooks that can't wrap the rest of the request in a callback. */
export function enterContext(ctx: ActingContext): void {
  store.enterWith(ctx);
}

/** Run `work` with a job's lease fence in force for every transaction it opens (S03-F13). */
export function withFence<T>(fence: NonNullable<ActingContext["fence"]>, work: () => T): T {
  return store.run({ ...currentContext(), fence }, work);
}
