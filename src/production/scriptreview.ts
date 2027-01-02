/**
 * Specular's script review (Sprint 03 §10), as rules. Pure functions.
 *
 * Nine passes, A–I, each with its own instructions. A pass belongs to a stage:
 * passes in the same stage can run side by side; a later stage waits until
 * every pass before it is done or skipped. Findings raised in a pass can be
 * blocking; a blocking finding stops approval until someone resolves it.
 * Approval needs the intended version to still be the latest, every pass done
 * or skipped, and no open blocking finding — unless a manager overrides with
 * a recorded reason. Nothing here rewrites a script or accepts a claim.
 */
export interface PassDef { code: string; label: string; stage: number; instructions: string }

/** The default template: stages can be changed per script, and passes skipped, by a manager. */
export const SCRIPT_PASSES: PassDef[] = [
  { code: "A", label: "Crossover explanation", stage: 1, instructions: "Does the opening explain the crossover clearly for someone who knows only one side?" },
  { code: "B", label: "Personality and power", stage: 1, instructions: "Each character acts and fights like themselves; power levels match the source." },
  { code: "C", label: "World building", stage: 1, instructions: "Settings and rules are set up before they matter." },
  { code: "D", label: "Lore accuracy", stage: 1, instructions: "Names, events and abilities match canon. Mark anything uncertain as a finding; don't guess." },
  { code: "E", label: "Uncertainty and stakes", stage: 1, instructions: "The outcome stays in doubt; the stakes are clear and rise." },
  { code: "F", label: "Retention", stage: 2, instructions: "Tighten for pace. Keep approved surviving text as it is; cut or move, don't rewrite what was already approved." },
  { code: "G", label: "Ending", stage: 2, instructions: "The ending pays off the setup and lands." },
  { code: "H", label: "Consistency", stage: 3, instructions: "Protect continuity after the edits: names, timeline, tone and facts agree from start to end." },
  { code: "I", label: "Final review", stage: 4, instructions: "Read it through once as the audience. Approve, or raise what still blocks it." },
];

export type PassState = "open" | "done" | "skipped";
export interface Pass { code: string; label: string; stage: number; state: PassState; reviewerPersonId: number | null; version: number | null }
export interface Finding { id: number; passCode: string; blocking: boolean; resolved: boolean }

/** Whether a pass can be completed now: its earlier stages must all be done or skipped. */
export function passWaitingOn(passes: Pass[], code: string): string[] {
  const me = passes.find((p) => p.code === code);
  if (!me) return [];
  return passes.filter((p) => p.stage < me.stage && p.state === "open").map((p) => p.code);
}

/** The passes that can be worked on now (open, and nothing earlier still open). */
export const activePasses = (passes: Pass[]) => passes.filter((p) => p.state === "open" && passWaitingOn(passes, p.code).length === 0);

/** Progress for the card and lists. */
export function reviewProgress(passes: Pass[], findings: Finding[]): { done: number; total: number; blocking: number; next: string[] } {
  const counted = passes.filter((p) => p.state !== "skipped");
  return { done: counted.filter((p) => p.state === "done").length, total: counted.length, blocking: findings.filter((f) => f.blocking && !f.resolved).length, next: activePasses(passes).map((p) => p.code) };
}

/**
 * What stops approval (S03-F07). Empty means it can be approved.
 * `intendedVersion` is the version the reviewer was looking at; `latestVersion` the newest handed in.
 */
export function approvalBlockers(input: { passes: Pass[]; findings: Finding[]; intendedVersion: number | null; latestVersion: number | null }): string[] {
  const out: string[] = [];
  if (input.latestVersion === null) out.push("Nothing has been handed in.");
  else if (input.intendedVersion !== null && input.intendedVersion !== input.latestVersion) out.push(`You were looking at version ${input.intendedVersion}, but version ${input.latestVersion} has been handed in since. Review the new one.`);
  const open = input.passes.filter((p) => p.state === "open");
  if (open.length) out.push(`Passes still open: ${open.map((p) => `${p.code} (${p.label})`).join(", ")}.`);
  const blocking = input.findings.filter((f) => f.blocking && !f.resolved);
  if (blocking.length) out.push(`${blocking.length} blocking finding${blocking.length === 1 ? "" : "s"} not resolved.`);
  return out;
}

/** Only the version mismatch can't be overridden: approving a version nobody looked at is never right. */
export const overridable = (blockers: string[]) => blockers.every((b) => !b.startsWith("You were looking at") && !b.startsWith("Nothing has been"));

/**
 * A word-level comparison of two versions of a script: runs of kept, added
 * and removed words (Myers' diff, so memory grows with the number of changes,
 * not the script's length). Returns null when the versions differ in more
 * than `maxEdits` places: too different to be worth marking up.
 */
export function wordDiff(before: string, after: string, maxEdits = 3000): Array<{ op: "same" | "add" | "del"; text: string }> | null {
  const a = before.split(/\s+/).filter(Boolean), b = after.split(/\s+/).filter(Boolean);
  const n = a.length, m = b.length, max = Math.min(n + m, maxEdits), off = max + 1;
  let v: Int32Array<ArrayBufferLike> = new Int32Array(2 * max + 3);
  const trace: Array<Int32Array<ArrayBufferLike>> = [];
  let found = -1;
  for (let d = 0; d <= max && found < 0; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[off + k - 1]! < v[off + k + 1]!) ? v[off + k + 1]! : v[off + k - 1]! + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) { x++; y++; }
      v[off + k] = x;
      if (x >= n && y >= m) { found = d; break; }
    }
  }
  if (found < 0) return null;
  // Walk back through the trace to recover the edits.
  const ops: Array<{ op: "same" | "add" | "del"; word: string }> = [];
  let x = n, y = m;
  for (let d = found; d > 0; d--) {
    v = trace[d]!;
    const k = x - y;
    const prevK = k === -d || (k !== d && v[off + k - 1]! < v[off + k + 1]!) ? k + 1 : k - 1;
    const prevX = v[off + prevK]!, prevY = prevX - prevK;
    while (x > prevX && y > prevY) { ops.push({ op: "same", word: a[--x]! }); y--; }
    if (x === prevX) ops.push({ op: "add", word: b[--y]! });
    else ops.push({ op: "del", word: a[--x]! });
  }
  while (x > 0 && y > 0) { ops.push({ op: "same", word: a[--x]! }); y--; }
  const out: Array<{ op: "same" | "add" | "del"; text: string }> = [];
  for (const o of ops.reverse()) {
    const last = out.at(-1);
    if (last && last.op === o.op) last.text += ` ${o.word}`;
    else out.push({ op: o.op, text: o.word });
  }
  return out;
}
