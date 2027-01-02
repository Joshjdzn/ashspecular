/**
 * Data classification (Sprint 03 §7). Every area of the board's data has a
 * level; features that move data somewhere (exports, the assistant's
 * snapshot to an AI provider, the Ecosystem Bridge) check it.
 *
 *   internal      operational facts any manager may see in scope
 *   confidential  money, contractor terms, scripts, availability details
 *   restricted    credentials, personnel cases, security history
 *
 * Nothing restricted ever leaves the board. Confidential data goes to an
 * external AI provider only when the owner allows it (Settings → AI sharing).
 */
export type Classification = "internal" | "confidential" | "restricted";

export const CLASSIFICATION: Record<string, Classification> = {
  records: "internal", uploads: "internal", deliverables: "internal", deliverable_versions: "internal", short_items: "internal", short_batches: "internal",
  inbox_state: "internal", goals: "internal", knowledge_articles: "internal", automation_rules: "internal",
  availability_windows: "confidential", fin_expenses: "confidential", fin_income: "confidential", fin_invoices: "confidential", fin_people: "confidential",
  fin_pay_models: "confidential", scripts: "confidential", hiring_candidates: "confidential", deliverable_extensions: "internal",
  accounts: "restricted", sessions: "restricted", account_recovery_codes: "restricted", app_settings: "restricted", team_cases: "restricted",
  team_case_notes: "restricted", audit_events: "restricted", access_grants: "restricted", custom_roles: "restricted", eco_connections: "restricted",
};

export const classify = (table: string): Classification => CLASSIFICATION[table] ?? "confidential";

/** Whether data of this level may go to an external AI provider. */
export const mayShareWithAi = (level: Classification, allowConfidential: boolean) => level === "internal" || (level === "confidential" && allowConfidential);
