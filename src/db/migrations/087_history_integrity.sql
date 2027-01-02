-- Sprint 03 §8: history can't be erased by a cascade. Deliverables, their
-- versions and review decisions, extension requests and invoice allocations
-- now refuse deletion of what they point at (RESTRICT) instead of vanishing
-- with it; the code archives or voids instead. No rows change.
ALTER TABLE deliverables DROP CONSTRAINT IF EXISTS deliverables_record_id_fkey;
ALTER TABLE deliverables ADD CONSTRAINT deliverables_record_id_fkey FOREIGN KEY (record_id) REFERENCES records(id) ON DELETE RESTRICT;
ALTER TABLE deliverables DROP CONSTRAINT IF EXISTS deliverables_short_item_id_fkey;
ALTER TABLE deliverables ADD CONSTRAINT deliverables_short_item_id_fkey FOREIGN KEY (short_item_id) REFERENCES short_items(id) ON DELETE RESTRICT;
ALTER TABLE deliverable_versions DROP CONSTRAINT IF EXISTS deliverable_versions_deliverable_id_fkey;
ALTER TABLE deliverable_versions ADD CONSTRAINT deliverable_versions_deliverable_id_fkey FOREIGN KEY (deliverable_id) REFERENCES deliverables(id) ON DELETE RESTRICT;
ALTER TABLE deliverable_extensions DROP CONSTRAINT IF EXISTS deliverable_extensions_deliverable_id_fkey;
ALTER TABLE deliverable_extensions ADD CONSTRAINT deliverable_extensions_deliverable_id_fkey FOREIGN KEY (deliverable_id) REFERENCES deliverables(id) ON DELETE RESTRICT;
ALTER TABLE fin_invoice_expenses DROP CONSTRAINT IF EXISTS fin_invoice_expenses_invoice_id_fkey;
ALTER TABLE fin_invoice_expenses ADD CONSTRAINT fin_invoice_expenses_invoice_id_fkey FOREIGN KEY (invoice_id) REFERENCES fin_invoices(id) ON DELETE RESTRICT;
ALTER TABLE fin_invoice_expenses DROP CONSTRAINT IF EXISTS fin_invoice_expenses_expense_id_fkey;
ALTER TABLE fin_invoice_expenses ADD CONSTRAINT fin_invoice_expenses_expense_id_fkey FOREIGN KEY (expense_id) REFERENCES fin_expenses(id) ON DELETE RESTRICT;

-- Channel renames and rebrands: every earlier name is kept against the
-- channel's stable id (channel_settings.id), so old references still resolve.
CREATE TABLE IF NOT EXISTS channel_name_history (
  id          BIGSERIAL PRIMARY KEY,
  channel_id  TEXT NOT NULL,
  old_name    TEXT NOT NULL,
  new_name    TEXT NOT NULL,
  renamed_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  renamed_by  TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS channel_name_history_old ON channel_name_history (lower(old_name));
