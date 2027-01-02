/**
 * Team rules (Sprint 02 §15, §17, §18, §27), pure.
 *
 * Workforce metrics describe delivery; they never decide anything about a
 * person. Cases and hiring stages move only when someone chooses to move
 * them, and no stage or outcome triggers anything by itself.
 */

export interface DeliveryFact { personId: number; dueAt: Date | null; approvedAt: Date | null; firstSubmittedAt: Date | null; versions: number; state: string }

export interface PersonMetrics { personId: number; finished: number; onTime: number; onTimeRate: number | null; firstPassRate: number | null; avgVersions: number | null; open: number; late: number }

/**
 * Per person over the facts given (the caller picks the window): finished
 * (approved) deliverables, how many were first handed in by their deadline,
 * how many were approved on the first version, and what's open or late now.
 * A rate needs at least 3 finished items, otherwise it's null ("too few").
 */
export function workforceMetrics(facts: DeliveryFact[], now = new Date()): PersonMetrics[] {
  const by = new Map<number, DeliveryFact[]>();
  for (const f of facts) by.set(f.personId, [...(by.get(f.personId) ?? []), f]);
  return [...by.entries()].map(([personId, list]) => {
    const done = list.filter((f) => f.state === "approved");
    const timed = done.filter((f) => f.dueAt && f.firstSubmittedAt);
    const onTime = timed.filter((f) => f.firstSubmittedAt!.getTime() <= f.dueAt!.getTime()).length;
    const firstPass = done.filter((f) => f.versions === 1).length;
    const open = list.filter((f) => f.state === "open" || f.state === "changes" || f.state === "submitted");
    return {
      personId,
      finished: done.length,
      onTime,
      onTimeRate: timed.length >= 3 ? onTime / timed.length : null,
      firstPassRate: done.length >= 3 ? firstPass / done.length : null,
      avgVersions: done.length ? Math.round((done.reduce((n, f) => n + f.versions, 0) / done.length) * 10) / 10 : null,
      open: open.length,
      late: open.filter((f) => f.dueAt && f.dueAt.getTime() < now.getTime() && f.state !== "submitted").length,
    };
  }).sort((a, b) => b.finished - a.finished || a.personId - b.personId);
}

export const HIRING_STAGES = ["applied", "screening", "trial", "offer", "hired", "declined", "withdrawn"] as const;
export type HiringStage = (typeof HIRING_STAGES)[number];
export const HIRING_LABEL: Record<HiringStage, string> = { applied: "Applied", screening: "Screening", trial: "Paid trial", offer: "Offer", hired: "Hired", declined: "Not going ahead", withdrawn: "Withdrew" };

/** Hiring moves: forward one step, or to a closed stage; closed candidates can be reopened to screening. Sending an offer or inviting someone is always done by a person outside this. */
export function hiringMoves(from: HiringStage): HiringStage[] {
  const open: HiringStage[] = ["applied", "screening", "trial", "offer"];
  const i = open.indexOf(from);
  if (i >= 0) return [...(open[i + 1] ? [open[i + 1]!] : ["hired" as const]), "declined", "withdrawn"];
  if (from === "hired") return [];
  return ["screening"];
}

export const CASE_KINDS = ["quality", "deadline", "conduct", "support", "other"] as const;
export const CASE_LABEL: Record<(typeof CASE_KINDS)[number], string> = { quality: "Quality", deadline: "Deadlines", conduct: "Conduct", support: "Support needed", other: "Other" };

/** Goal progress: value against target (0–100, capped), or null without a value. */
export function goalProgress(value: number | null, target: number): number | null {
  if (value === null || !Number.isFinite(value)) return null;
  if (target <= 0) return 100;
  return Math.max(0, Math.min(100, Math.round((value / target) * 100)));
}

export const slugOf = (title: string) => title.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "article";
