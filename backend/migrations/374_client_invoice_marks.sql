-- 374: Client Invoices (superadmin). One row per sale that has been marked:
-- was the client's invoice sent, and on which date. The list itself is not
-- stored -- it is the policies whose 1st Monthly Status is Approved AND whose
-- payment support marked as charged (mig 373). Only the mark lives here.

CREATE TABLE IF NOT EXISTS client_invoice_marks (
  sale_id      uuid PRIMARY KEY REFERENCES sales(id) ON DELETE CASCADE,
  invoice_sent boolean NOT NULL DEFAULT false,
  invoice_date date,
  updated_by   uuid,
  updated_at   timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE client_invoice_marks ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON client_invoice_marks FROM anon, authenticated;

INSERT INTO schema_migrations (filename, note)
VALUES ('374_client_invoice_marks.sql',
        'client_invoice_marks: invoice sent + invoice date per sale, for the superadmin Client Invoices report')
ON CONFLICT (filename) DO NOTHING;
