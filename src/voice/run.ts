/**
 * Analysing a recording: the speaker's directory, one Claude call (reserved
 * against the daily caps first), the rules in analysis.ts, then saved. Runs
 * after the recording is saved, so a slow call never loses the recording;
 * a failure is recorded on it and can be retried.
 */
import type { Principal } from "../auth/permissions.js";
import { aiSettings, featureOn, release, reserve } from "../ai/controls.js";
import { askClaude, canUseClaude, claudeErrorOf, modelFor } from "../ai/claude.js";
import { pool } from "../db/pool.js";
import { failAnalysis, getRecording, markAnalysing, saveAnalysis, decideProposal } from "../db/voice.js";
import { ANALYSIS, SYSTEM, autoFileable, refine } from "./analysis.js";
import { voiceContext } from "./context.js";

/** Analyses per person per day. One bounds table, used by every form that sets it. */
export const VOICE_BOUNDS = { min: 1, max: 200, fallback: 40 } as const;
export function voiceDailyCap(env: NodeJS.ProcessEnv = process.env): number {
  const n = Math.round(Number(env.VOICE_DAILY_CAP));
  return Number.isFinite(n) && n >= VOICE_BOUNDS.min && n <= VOICE_BOUNDS.max ? n : VOICE_BOUNDS.fallback;
}
export const voiceKey = (accountId: number | null) => `voice:${accountId ?? "owner"}`;
const MAX_TRANSCRIPT = 40_000;

/** Whether the owner lets clearly low-risk, settled notes file themselves (off until switched on). */
export async function autoFileOn(): Promise<boolean> {
  const { rows } = await pool.query("SELECT value FROM app_settings WHERE key = 'voice.autofile'").catch(() => ({ rows: [] as Array<{ value: string }> }));
  return rows[0]?.value === "on";
}

export async function voiceReady(): Promise<{ ok: boolean; why: string }> {
  if (!canUseClaude()) return { ok: false, why: "Organising needs a Claude key (Settings → Keys). Your recording and transcript are still saved." };
  const s = await aiSettings();
  if (!featureOn(s, "voice")) return { ok: false, why: "Voice organising is switched off in Settings → AI. Your recording and transcript are still saved." };
  return { ok: true, why: "" };
}

export async function analyseRecording(id: number, p: Principal): Promise<{ ok: boolean; message: string }> {
  const got = await getRecording(id);
  if (!got) return { ok: false, message: "That recording is gone." };
  const { recording } = got;
  if (!recording.transcript.trim()) { await failAnalysis(id, "There's no transcript to organise yet: type or paste what was said."); return { ok: false, message: "No transcript yet." }; }
  const ready = await voiceReady();
  if (!ready.ok) { await failAnalysis(id, ready.why); return { ok: false, message: ready.why }; }
  if (!(await markAnalysing(id))) return { ok: false, message: "It's already being organised." };
  const settings = await aiSettings();
  const key = voiceKey(p.accountId);
  const refused = await reserve(key, voiceDailyCap(), settings);
  if (refused) { await failAnalysis(id, refused); return { ok: false, message: refused }; }
  try {
    const ctx = await voiceContext(p, { shareConfidential: settings.shareConfidential, focus: recording.contextKind ? { kind: recording.contextKind, ref: recording.contextRef ?? "", label: recording.contextLabel ?? "" } : null });
    const transcript = recording.transcript.slice(0, MAX_TRANSCRIPT).replace(/<\/?(transcript|directory)>/gi, "");
    const r = await askClaude({
      model: modelFor("voice"), system: SYSTEM, schema: ANALYSIS, effort: "medium", maxTokens: Math.max(settings.maxTokens, 4000), what: key,
      content: [{ type: "text", text: `Recording type: ${recording.mode}.\n<directory>\n${ctx.text}\n</directory>\n\n<transcript>\n${transcript}\n</transcript>` }],
    });
    const proposals = refine(r.parsed, ctx.directory, transcript);
    await saveAnalysis(id, r.parsed.summary, { ...r.parsed, proposals: undefined, model: r.model }, proposals);
    // Auto-filing: only when the owner switched it on, and only settled, unambiguous, low-risk notes (kept in the voice log; nothing else changes).
    if (await autoFileOn()) {
      const fresh = await getRecording(id);
      for (const prop of fresh?.proposals ?? []) if (prop.status === "proposed" && autoFileable(prop)) await decideProposal(prop.id, { status: "approved", by: "auto-filed", outcome: "filed automatically (low-risk note)" });
    }
    return { ok: true, message: `Organised into ${proposals.length} proposal${proposals.length === 1 ? "" : "s"}.` };
  } catch (err) {
    const e = claudeErrorOf(err);
    console.error("[voice] analysis failed:", e.message);
    await release(key);
    await failAnalysis(id, e.message);
    return { ok: false, message: e.message };
  }
}
