-- 366: a FOLLOW-UP CALL on the support desk.
--
-- "Log Call" records a retention call (it opens a case and claims the
-- customer). A support agent also rings customers themselves to follow up, and
-- those calls had nowhere to go. They are a third kind of support_notes line
-- (mig 365): no case, no claim, counted per policy on the First Monthly list.
ALTER TABLE public.support_notes
  DROP CONSTRAINT IF EXISTS support_notes_kind_check,
  ADD CONSTRAINT support_notes_kind_check
    CHECK (kind = ANY (ARRAY['comment'::text, 'policy_update'::text, 'follow_up_call'::text]));
