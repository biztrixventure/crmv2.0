-- 373: the support desk ASKS for a cancellation; compliance decides.
--      + "payment charged by support" mark on a policy.
--
-- 1. support_cancel_requests -- a support agent no longer cancels a policy.
--    POST /support/policies/:id/cancel files a request here; compliance
--    approves (compliance's own update then cancels the sale, in the
--    reviewer's name) or rejects. One PENDING request per sale.
--    sale_id is ON DELETE SET NULL with the customer snapshotted, like
--    retention_cases: deleting a sale must not erase the record (mig 352).
-- 2. support_payment_charged -- one row per sale the support agent ticked
--    "Payment charged by support" on. Unticking sets charged=false (no delete).
--
-- Both service-role only (RLS on, no policies), like the rest of the desk.

CREATE TABLE IF NOT EXISTS support_cancel_requests (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  sale_id                 uuid REFERENCES sales(id) ON DELETE SET NULL,
  client_name             text,
  customer_name           text,
  reference_no            text,
  cancellation_date       date NOT NULL,
  cancellation_reason_key text NOT NULL,
  note                    text,
  status                  text NOT NULL DEFAULT 'pending'
                          CHECK (status IN ('pending', 'approved', 'rejected')),
  requested_by            uuid NOT NULL,
  requested_at            timestamptz NOT NULL DEFAULT now(),
  decided_by              uuid,
  decided_at              timestamptz,
  decision_note           text
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_support_cancel_pending
  ON support_cancel_requests (sale_id) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_support_cancel_status
  ON support_cancel_requests (status, requested_at DESC);

ALTER TABLE support_cancel_requests ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON support_cancel_requests FROM anon, authenticated;

CREATE TABLE IF NOT EXISTS support_payment_charged (
  sale_id     uuid PRIMARY KEY REFERENCES sales(id) ON DELETE CASCADE,
  charged     boolean NOT NULL DEFAULT true,
  client_name text,
  updated_by  uuid,
  updated_at  timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE support_payment_charged ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON support_payment_charged FROM anon, authenticated;

INSERT INTO schema_migrations (filename, note)
VALUES ('373_support_cancel_requests_payment_charged.sql',
        'support_cancel_requests (support asks, compliance decides) + support_payment_charged (payment charged by support mark)')
ON CONFLICT (filename) DO NOTHING;
