-- 370: a policy timeline event names the person who DID it.
--
-- fn_log_policy_event credited every status change to
--   COALESCE(compliance_reviewed_by, last_modified_by, ...)
-- compliance_reviewed_by is whoever APPROVED the sale, and it stays on the row.
-- So a policy cancelled weeks later by a support agent (or by another
-- compliance user) was shown as cancelled by the approver: all 18 support-desk
-- cancellations read "MIS Compliance".
--
-- Now: the reviewer is the actor only when THIS update stamped the review
-- (approve / return). Otherwise it is last_modified_by, which every route
-- stamps with the caller.
--
-- The function body is patched in place (one expression), so nothing else in
-- it can drift from what is live. It raises if the expression is not found.

DO $$
DECLARE
  def text;
  old_expr text := 'who := COALESCE(NEW.compliance_reviewed_by, NEW.last_modified_by, NEW.submitted_by, NEW.created_by);';
  new_expr text := 'who := CASE WHEN NEW.compliance_reviewed_at IS DISTINCT FROM OLD.compliance_reviewed_at
                       OR NEW.compliance_reviewed_by IS DISTINCT FROM OLD.compliance_reviewed_by
                  THEN COALESCE(NEW.compliance_reviewed_by, NEW.last_modified_by, NEW.submitted_by, NEW.created_by)
                  ELSE COALESCE(NEW.last_modified_by, NEW.compliance_reviewed_by, NEW.submitted_by, NEW.created_by) END;';
BEGIN
  SELECT pg_get_functiondef(p.oid) INTO def FROM pg_proc p
   WHERE p.proname = 'fn_log_policy_event' AND p.pronamespace = 'public'::regnamespace;
  IF position(new_expr IN def) > 0 THEN RETURN; END IF;          -- already applied
  IF position(old_expr IN def) = 0 THEN RAISE EXCEPTION 'fn_log_policy_event: actor expression not found'; END IF;
  EXECUTE replace(def, old_expr, new_expr);
END $$;

-- The cancellations the support desk already made. Each one is matched to the
-- sale's own edit_history entry (role support_agent, written in the same
-- request, so within seconds of the event). Originals are kept.
CREATE TABLE IF NOT EXISTS policy_events_backfill_370 (
  event_id uuid PRIMARY KEY, old_actor_id uuid, new_actor_id uuid, fixed_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE policy_events_backfill_370 ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON policy_events_backfill_370 FROM anon, authenticated;

WITH h AS (
  SELECT s.id AS sale_id, (e.value->>'editor_id')::uuid AS editor,
         COALESCE((e.value->>'timestamp')::timestamptz, (e.value->>'at')::timestamptz, (e.value->>'edited_at')::timestamptz) AS at
    FROM sales s, jsonb_array_elements(s.edit_history) e
   WHERE jsonb_typeof(s.edit_history) = 'array'
     AND e.value->>'role' = 'support_agent' AND e.value->>'new_status' = 'cancelled'
), fix AS (
  SELECT pe.id, pe.actor_id AS old_actor, h.editor
    FROM h JOIN policy_events pe ON pe.sale_id = h.sale_id AND pe.event_type = 'cancelled'
     AND abs(extract(epoch FROM (pe.created_at - h.at))) < 10
   WHERE pe.actor_id IS DISTINCT FROM h.editor AND h.editor IS NOT NULL
), saved AS (
  INSERT INTO policy_events_backfill_370 (event_id, old_actor_id, new_actor_id)
  SELECT id, old_actor, editor FROM fix ON CONFLICT (event_id) DO NOTHING RETURNING event_id, new_actor_id
)
UPDATE policy_events pe SET actor_id = saved.new_actor_id FROM saved WHERE pe.id = saved.event_id;

-- Every other past cancellation was checked against field_audit_log.changed_by.
-- One more was wrong (a resell-flow move to compliance_cancelled). By id, never by rule.
WITH fix AS (
  SELECT pe.id, pe.actor_id AS old_actor, f.changed_by AS editor FROM policy_events pe
  JOIN LATERAL (SELECT changed_by FROM field_audit_log f WHERE f.table_name = 'sales' AND f.record_id = pe.sale_id
                 AND f.changes ? 'status' AND abs(extract(epoch FROM (f.changed_at - pe.created_at))) < 5 LIMIT 1) f ON true
  WHERE pe.id = '471e4ea7-04b7-40b6-a657-72362c078a0a' AND f.changed_by IS NOT NULL AND f.changed_by IS DISTINCT FROM pe.actor_id
), saved AS (
  INSERT INTO policy_events_backfill_370 (event_id, old_actor_id, new_actor_id)
  SELECT id, old_actor, editor FROM fix ON CONFLICT (event_id) DO NOTHING RETURNING event_id, new_actor_id
)
UPDATE policy_events pe SET actor_id = saved.new_actor_id FROM saved WHERE pe.id = saved.event_id;
