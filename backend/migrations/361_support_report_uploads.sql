-- ============================================================================
-- 361 -- the client's payment reports, uploaded into the support desk
--
-- A client's payment processor sends two spreadsheets, both keyed on the
-- client's own Policy Number (sales.policy_number, form field PolicyNumber):
--   Payment Transactions -- one row per charge attempt (APPROVED / DECLINED,
--                           decline code + reason)
--   Delinquent           -- one row per policy that is behind
-- An admin, compliance or the support manager uploads them; agents see the
-- result on their lists, marked as coming from a file.
--
-- first_monthly_steps gains `source` ('agent' | 'file') and `upload_id`, and
-- `agent_id` becomes nullable: a status filled from a report was not logged by
-- anyone, and crediting it to the uploader would put it in their Agent Report.
--
-- No card number is stored. The reports carry "Credit Card Last4"; it is
-- dropped at parse time.
--
-- ADDITIVE ONLY. Verify:
--   SELECT count(*) FROM support_report_uploads;   -- 0
--   SELECT is_nullable FROM information_schema.columns
--    WHERE table_name='first_monthly_steps' AND column_name='agent_id';  -- YES
-- ============================================================================

CREATE TABLE IF NOT EXISTS support_report_uploads (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind               text NOT NULL CHECK (kind IN ('payment','delinquent')),
  file_name          text,
  seller             text,
  uploaded_by        uuid NOT NULL,
  uploaded_at        timestamptz NOT NULL DEFAULT now(),
  row_count          integer NOT NULL DEFAULT 0,
  matched            integer NOT NULL DEFAULT 0,
  unmatched          integer NOT NULL DEFAULT 0,
  applied            integer NOT NULL DEFAULT 0,
  kept_agent         integer NOT NULL DEFAULT 0,
  unmatched_policies jsonb NOT NULL DEFAULT '[]'::jsonb
);
CREATE INDEX IF NOT EXISTS idx_support_uploads_at ON support_report_uploads (uploaded_at DESC);

CREATE TABLE IF NOT EXISTS support_payment_txns (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  upload_id       uuid REFERENCES support_report_uploads(id) ON DELETE SET NULL,
  sale_id         uuid REFERENCES sales(id) ON DELETE SET NULL,
  policy_number   text NOT NULL,
  account_number  text NOT NULL DEFAULT '',
  customer_name   text NOT NULL DEFAULT '',
  amount          numeric(12,2) NOT NULL DEFAULT 0,
  txn_date        date NOT NULL,
  payment_type    text NOT NULL DEFAULT '',
  approval_status text NOT NULL DEFAULT '',
  decline_code    text NOT NULL DEFAULT '',
  decline_reason  text NOT NULL DEFAULT '',
  payments_made   integer,
  created_at      timestamptz NOT NULL DEFAULT now(),
  -- the same charge in a second upload is the same row
  CONSTRAINT uq_support_payment_txn UNIQUE (policy_number, txn_date, amount, approval_status, decline_code)
);
CREATE INDEX IF NOT EXISTS idx_support_txn_sale ON support_payment_txns (sale_id);

CREATE TABLE IF NOT EXISTS support_delinquency (
  policy_number      text PRIMARY KEY,
  sale_id            uuid REFERENCES sales(id) ON DELETE SET NULL,
  upload_id          uuid REFERENCES support_report_uploads(id) ON DELETE SET NULL,
  seller             text NOT NULL DEFAULT '',
  is_current         boolean NOT NULL DEFAULT true,
  account_number     text NOT NULL DEFAULT '',
  customer_name      text NOT NULL DEFAULT '',
  days_delinquent    integer,
  next_due_date      date,
  total_due          numeric(12,2),
  due_amount         numeric(12,2),
  ledger_balance     numeric(12,2),
  payments_made      integer,
  payments_remaining integer,
  payment_method     text NOT NULL DEFAULT '',
  administrator      text NOT NULL DEFAULT '',
  decline_code       text NOT NULL DEFAULT '',
  decline_message    text NOT NULL DEFAULT '',
  decline_status     text NOT NULL DEFAULT '',
  cancellation_date  date,
  updated_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_support_delinq_sale ON support_delinquency (sale_id) WHERE is_current;

ALTER TABLE support_report_uploads ENABLE ROW LEVEL SECURITY;
ALTER TABLE support_payment_txns   ENABLE ROW LEVEL SECURITY;
ALTER TABLE support_delinquency    ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON support_report_uploads, support_payment_txns, support_delinquency FROM anon, authenticated;

ALTER TABLE first_monthly_steps ALTER COLUMN agent_id DROP NOT NULL;
ALTER TABLE first_monthly_steps
  ADD COLUMN IF NOT EXISTS source    text NOT NULL DEFAULT 'agent',
  ADD COLUMN IF NOT EXISTS upload_id uuid;
ALTER TABLE first_monthly_steps
  ADD CONSTRAINT first_monthly_steps_source_check CHECK (source IN ('agent','file'));
