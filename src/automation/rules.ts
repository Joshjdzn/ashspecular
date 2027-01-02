/**
 * Automation rules (Sprint 02 §29): the rules themselves, pure. A rule says
 * "when <trigger> has been true for <threshold>, notify people with
 * <permission> in their Inbox". The job (jobs/rules.ts) finds candidate
 * events; evaluate() decides which fire. Safe by construction:
 * - the only action is an in-app notice; nothing leaves the board, no money
 *   moves, no one's work, pay or standing changes;
 * - rules start disabled and in dry run;
 * - each rule fires at most once per event (the event key is stable).
 */
import type { Permission } from "../auth/permissions.js";

export const TRIGGERS = {
  deliverable_overdue: { label: "A deliverable is past its deadline", unit: "hours late", fallback: 24, max: 720 },
  review_waiting: { label: "A handed-in version waits for review", unit: "hours waiting", fallback: 24, max: 720 },
  extension_waiting: { label: "An extension request waits for an answer", unit: "hours waiting", fallback: 12, max: 720 },
  invoice_waiting: { label: "An invoice waits to be checked", unit: "days waiting", fallback: 5, max: 90 },
  shorts_reserve_low: { label: "A channel's Shorts reserve is low", unit: "ready Shorts or fewer", fallback: 3, max: 100 },
} as const;
export type Trigger = keyof typeof TRIGGERS;
export const isTrigger = (v: unknown): v is Trigger => typeof v === "string" && v in TRIGGERS;

/** Who a rule can notify: people with one of these permissions. Finance rules only Finance. */
export const NOTIFY: Record<Trigger, Permission[]> = {
  deliverable_overdue: ["production.edit", "production.view", "people.manage"],
  review_waiting: ["production.edit", "production.view"],
  extension_waiting: ["production.edit", "production.view"],
  invoice_waiting: ["finance.edit", "finance.view"],
  shorts_reserve_low: ["production.edit", "production.view"],
};

export const thresholdOf = (t: Trigger, v: unknown) => {
  const n = Math.round(Number(v));
  return Number.isFinite(n) && n >= 0 && n <= TRIGGERS[t].max ? n : TRIGGERS[t].fallback;
};

/** A candidate event: something that may have been true long enough. `age` is in the trigger's unit. */
export interface Candidate { key: string; age: number; title: string; href: string; channel: string | null }

/** Which candidates fire for a rule: at or past the threshold (reserve: at or below it), not already fired. */
export function evaluate(rule: { trigger: Trigger; threshold: number }, candidates: Candidate[], alreadyFired: Set<string>): Candidate[] {
  const hit = (c: Candidate) => (rule.trigger === "shorts_reserve_low" ? c.age <= rule.threshold : c.age >= rule.threshold);
  return candidates.filter((c) => hit(c) && !alreadyFired.has(c.key));
}
