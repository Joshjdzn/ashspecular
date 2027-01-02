-- Invoices, verification and the payment queue (Sprint 02 §20–§22).
-- An invoice is what a contractor says they're owed for a period; the board
-- checks it against the work logged for them (unpaid contractor expenses in
-- that period) and shows any difference. Approved invoices wait in the
-- payment queue for the studio's payment window. The board never moves
-- money: someone pays outside it, then records the payment with its
-- reference. Nothing existing changes.
CREATE TABLE IF NOT EXISTS fin_invoices (
  id                BIGSERIAL PRIMARY KEY,
  person_id         BIGINT NOT NULL REFERENCES fin_people(id) ON DELETE RESTRICT,
  number            TEXT NOT NULL DEFAULT '',
  period_start      DATE NOT NULL,
  period_end        DATE NOT NULL,
  amount_cents      BIGINT NOT NULL CHECK (amount_cents >= 0),
  document_url      TEXT NOT NULL DEFAULT '',
  note              TEXT NOT NULL DEFAULT '',
  submitted_via     TEXT NOT NULL DEFAULT 'manual' CHECK (submitted_via IN ('portal', 'manual')),
  submitted_by      TEXT NOT NULL DEFAULT '',
  submitted_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  status            TEXT NOT NULL DEFAULT 'submitted' CHECK (status IN ('submitted', 'approved', 'disputed', 'paid', 'void')),
  calculated_cents  BIGINT,
  decided_by        TEXT,
  decided_at        TIMESTAMPTZ,
  dispute_reason    TEXT NOT NULL DEFAULT '',
  pay_window_start  DATE,
  paid_on           DATE,
  payment_reference TEXT,
  paid_recorded_by  TEXT,
  CHECK (period_end >= period_start),
  CHECK (status <> 'paid' OR (paid_on IS NOT NULL AND payment_reference IS NOT NULL AND length(payment_reference) >= 4))
);
CREATE INDEX IF NOT EXISTS fin_invoices_person ON fin_invoices (person_id, period_start);
CREATE INDEX IF NOT EXISTS fin_invoices_open ON fin_invoices (status) WHERE status IN ('submitted', 'approved', 'disputed');
-- The contractor expenses an invoice covers, chosen when it's approved.
CREATE TABLE IF NOT EXISTS fin_invoice_expenses (
  invoice_id  BIGINT NOT NULL REFERENCES fin_invoices(id) ON DELETE CASCADE,
  expense_id  BIGINT NOT NULL REFERENCES fin_expenses(id) ON DELETE CASCADE,
  PRIMARY KEY (invoice_id, expense_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS fin_invoice_expenses_once ON fin_invoice_expenses (expense_id);
