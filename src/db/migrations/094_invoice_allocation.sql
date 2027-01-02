-- Sprint 03 S03-F10/F11: accurate invoice settlement. Additive.
-- fin_allocations: which logged work (and how much of it, in cents) an
-- approved invoice covers. Work beyond the invoice stays outstanding.
-- fin_payments: the ledger of payments recorded against an invoice —
-- partial or several payments, reversals (never deletes) and documented
-- adjustments (deductions, reimbursements). Expense amounts are never changed;
-- an expense is marked paid only when payments fully cover it.
-- Invoices approved before this migration keep their fin_invoice_expenses
-- links as they were (shown as the earlier way of settling).
CREATE TABLE IF NOT EXISTS fin_allocations (
  id          BIGSERIAL PRIMARY KEY,
  invoice_id  BIGINT NOT NULL REFERENCES fin_invoices(id) ON DELETE RESTRICT,
  expense_id  BIGINT NOT NULL REFERENCES fin_expenses(id) ON DELETE RESTRICT,
  cents       BIGINT NOT NULL CHECK (cents > 0),
  seq         INTEGER NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  released_at TIMESTAMPTZ,
  released_by TEXT
);
CREATE INDEX IF NOT EXISTS fin_allocations_invoice ON fin_allocations (invoice_id, seq) WHERE released_at IS NULL;
CREATE INDEX IF NOT EXISTS fin_allocations_expense ON fin_allocations (expense_id) WHERE released_at IS NULL;
CREATE TABLE IF NOT EXISTS fin_payments (
  id           BIGSERIAL PRIMARY KEY,
  invoice_id   BIGINT NOT NULL REFERENCES fin_invoices(id) ON DELETE RESTRICT,
  kind         TEXT NOT NULL CHECK (kind IN ('payment', 'reversal', 'adjustment')),
  amount_cents BIGINT NOT NULL,
  paid_on      DATE,
  reference    TEXT NOT NULL DEFAULT '',
  note         TEXT NOT NULL DEFAULT '',
  reverses_id  BIGINT REFERENCES fin_payments(id) ON DELETE RESTRICT,
  recorded_by  TEXT NOT NULL DEFAULT '',
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (kind = 'adjustment' OR amount_cents > 0),
  CHECK (kind <> 'payment' OR (paid_on IS NOT NULL AND length(reference) >= 4)),
  CHECK (kind <> 'reversal' OR reverses_id IS NOT NULL),
  CHECK (kind <> 'adjustment' OR length(note) >= 4)
);
CREATE INDEX IF NOT EXISTS fin_payments_invoice ON fin_payments (invoice_id);
-- The same reference can't be recorded twice on one invoice, and a payment is reversed at most once.
CREATE UNIQUE INDEX IF NOT EXISTS fin_payments_reference_once ON fin_payments (invoice_id, lower(reference)) WHERE kind = 'payment';
CREATE UNIQUE INDEX IF NOT EXISTS fin_payments_reversed_once ON fin_payments (reverses_id) WHERE reverses_id IS NOT NULL;
ALTER TABLE fin_invoices ADD COLUMN IF NOT EXISTS approved_cents BIGINT;
-- One live invoice per number per person, where existing data allows it.
-- Existing duplicates are left as they are (listed as anomalies on the board).
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM fin_invoices WHERE number <> '' AND status <> 'void'
     GROUP BY person_id, lower(number) HAVING count(*) > 1
  ) THEN
    CREATE UNIQUE INDEX IF NOT EXISTS fin_invoices_number_once ON fin_invoices (person_id, lower(number)) WHERE number <> '' AND status <> 'void';
  ELSE
    RAISE NOTICE 'fin_invoices has duplicate invoice numbers: the uniqueness index was not created; see Finance → Invoices → anomalies';
  END IF;
END $$;
