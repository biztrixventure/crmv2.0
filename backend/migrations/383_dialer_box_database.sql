-- 383: a read-only database login per dialer box.
--
-- The CRM talks to each VICIdial box through non_agent_api, which answers one
-- lead at a time and knows a call only when a recording exists. The dialer's
-- own database names the agent on every call. These columns hold a READ-ONLY
-- MySQL login per box, typed in at Admin -> VICIdial -> Dialer boxes.
--
-- vicidial_boxes is service-role only (like app_secrets); the API never returns
-- db_pass, only whether one is set. Additive only.

ALTER TABLE public.vicidial_boxes
  ADD COLUMN IF NOT EXISTS db_host text,
  ADD COLUMN IF NOT EXISTS db_port integer,
  ADD COLUMN IF NOT EXISTS db_name text,
  ADD COLUMN IF NOT EXISTS db_user text,
  ADD COLUMN IF NOT EXISTS db_pass text,
  ADD COLUMN IF NOT EXISTS db_tested_at timestamptz,
  ADD COLUMN IF NOT EXISTS db_test_result jsonb;
