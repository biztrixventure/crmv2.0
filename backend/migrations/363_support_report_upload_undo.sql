-- ============================================================================
-- 363 -- an uploaded report can be undone
--
-- The wrong file, or the right file for the wrong week, has to come back out.
-- An upload row is never deleted (it is the record of who did what); it is
-- stamped undone, and `undo_data` holds what the upload overwrote so the undo
-- can put it back:
--   payment    -> replaced_steps: the 1st Monthly Statuses an AGENT had set by
--                 hand that this report overrode (only an Approved does that)
--   delinquent -> replaced_rows: the seller's delinquent list as it stood
--                 before this report replaced it
--
-- ADDITIVE ONLY.
-- ============================================================================
ALTER TABLE support_report_uploads
  ADD COLUMN IF NOT EXISTS undone_at timestamptz,
  ADD COLUMN IF NOT EXISTS undone_by uuid,
  ADD COLUMN IF NOT EXISTS undo_data jsonb NOT NULL DEFAULT '{}'::jsonb;
