-- ============================================================================
-- 364 -- every change to a first-monthly step is remembered
--
-- first_monthly_steps holds ONE row per (sale, step), so a status that changes
-- overwrites the one before: last week's "Insufficient funds" is gone the
-- moment this week's report says Approved, and the policy History could only
-- ever show the latest. This log keeps each write -- what it was, what it
-- became, and whether a report or an agent did it -- so the History reads
-- "Insufficient funds -> Approved".
--
-- Written by the code that writes the step (the report upload and the agent's
-- own entry). An undone upload takes its own log rows with it.
--
-- ADDITIVE ONLY.
-- ============================================================================
CREATE TABLE IF NOT EXISTS first_monthly_step_log (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  sale_id     uuid NOT NULL REFERENCES sales(id) ON DELETE CASCADE,
  step        text NOT NULL,
  old_result  text,
  new_result  text NOT NULL,
  old_source  text,
  new_source  text NOT NULL DEFAULT 'agent',
  note        text,
  upload_id   uuid,
  changed_by  uuid,
  changed_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_fm_step_log_sale ON first_monthly_step_log (sale_id, changed_at);
CREATE INDEX IF NOT EXISTS idx_fm_step_log_upload ON first_monthly_step_log (upload_id) WHERE upload_id IS NOT NULL;

ALTER TABLE first_monthly_step_log ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON first_monthly_step_log FROM anon, authenticated;
