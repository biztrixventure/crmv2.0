-- 372: what came of a closer tag -- "Saved by closer" / "Not saved by closer".
--
-- A support agent tags a closer on a policy; the closer replies. The agent then
-- records whether the CLOSER saved the customer. That is the closer's result,
-- not the agent's: it lives on the tag (Tagged Closers), never on a
-- retention_case, so it does not count in the agent's own Saved / Not Saved.
-- Additive only. NULL = not marked yet.

ALTER TABLE retention_tags
  ADD COLUMN IF NOT EXISTS closer_outcome text
    CHECK (closer_outcome IS NULL OR closer_outcome IN ('saved', 'not_saved')),
  ADD COLUMN IF NOT EXISTS outcome_by uuid,
  ADD COLUMN IF NOT EXISTS outcome_at timestamptz;

INSERT INTO schema_migrations (filename, note)
VALUES ('372_tag_closer_outcome.sql', 'Support: closer_outcome (saved / not_saved) on retention_tags, set by the support agent')
ON CONFLICT (filename) DO NOTHING;
