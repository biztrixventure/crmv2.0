-- ============================================================================
-- 365 -- any number of first-monthly follow-ups, and notes without a call
--
-- 1. first_monthly_steps.step was CHECKed to fu1 | fu2 | fu3 | final. The
--    support admin now sets how many follow-ups there are (business_config
--    'support.first_monthly'), so the check becomes a pattern: fu1 .. fu99, or
--    final. No row is rewritten; lowering the number only hides a column.
--
-- 2. support_notes: a line an agent writes on a policy WITHOUT logging a
--    retention call -- a plain comment, or a "policy update" call (the customer
--    rang to change their miles / address / card; nobody is being saved, so it
--    must not open a retention case).
--
-- Service-role only, like every support table.
-- ============================================================================

ALTER TABLE first_monthly_steps DROP CONSTRAINT IF EXISTS first_monthly_steps_step_check;
ALTER TABLE first_monthly_steps
  ADD CONSTRAINT first_monthly_steps_step_check CHECK (step ~ '^(fu[1-9][0-9]?|final)$');

CREATE TABLE IF NOT EXISTS support_notes (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  sale_id       uuid REFERENCES sales(id) ON DELETE SET NULL,
  kind          text NOT NULL DEFAULT 'comment' CHECK (kind IN ('comment', 'policy_update')),
  note          text NOT NULL,
  agent_id      uuid,
  -- Snapshot, so the line still reads after the sale is gone (mig 352).
  client_name   text,
  customer_name text,
  reference_no  text,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_support_notes_sale ON support_notes (sale_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_support_notes_agent ON support_notes (agent_id, created_at DESC);

ALTER TABLE support_notes ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON support_notes FROM anon, authenticated;
