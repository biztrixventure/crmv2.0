-- ============================================================================
-- 371_hrms_people_and_figures.sql
--
-- CRM <-> HRMS, second step. The hourly approved-sales push (mig 349,
-- utils/hrmsSync.js) is untouched. This adds, per outgoing link:
--
--   send_metrics         CRM -> HRMS per-agent figures (utils/hrmsMetrics.js)
--   read_people          HRMS -> CRM roster + leave    (utils/hrmsPeople.js)
--   act_on_deactivation  disable the CRM login of a person HR deactivated
--
-- All three default to FALSE: a link that exists today keeps doing exactly
-- what it did (sales only) until a superadmin switches something on.
--
-- hrms_people  = the roster as HR last told it, one row per (link, SIP id),
--                matched to a CRM user through the dialer ids.
-- hrms_events  = the webhook inbox. The event id is the primary key, so a
--                repeated delivery is a no-op.
--
-- Additive only. Service-role only, like outgoing_links itself.
-- ============================================================================

ALTER TABLE public.outgoing_links
  ADD COLUMN IF NOT EXISTS send_metrics        boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS read_people         boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS act_on_deactivation boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS webhook_token       text,          -- names the link in POST /api/hrms/hook/<token>
  ADD COLUMN IF NOT EXISTS webhook_secret      text,          -- HRMS signing secret (whsec_...); never returned by the API
  ADD COLUMN IF NOT EXISTS metrics_run_at      timestamptz,
  ADD COLUMN IF NOT EXISTS metrics_result      jsonb,
  ADD COLUMN IF NOT EXISTS people_run_at       timestamptz,
  ADD COLUMN IF NOT EXISTS people_result       jsonb;

CREATE UNIQUE INDEX IF NOT EXISTS uq_outgoing_links_webhook_token
  ON public.outgoing_links (webhook_token) WHERE webhook_token IS NOT NULL;

CREATE TABLE IF NOT EXISTS public.hrms_people (
  link_id         uuid        NOT NULL REFERENCES public.outgoing_links(id) ON DELETE CASCADE,
  sip_id          text        NOT NULL,                 -- HRMS SIP id = the person's main dialer user, upper-cased
  name            text,
  status          text,                                 -- as HR words it
  active          boolean,                              -- NULL = HR did not say
  left_at         text,
  department      text,
  designation     text,
  manager_sip_id  text,
  manager_name    text,
  accounts        text[]      NOT NULL DEFAULT '{}',    -- every dialer user HR links to the person, upper-cased
  user_id         uuid,                                 -- the CRM user holding one of those ids; NULL = no match
  on_leave_today  boolean     NOT NULL DEFAULT false,
  leave_until     text,
  leave_today     jsonb,
  upcoming_leave  jsonb,
  seen_at         timestamptz NOT NULL DEFAULT now(),   -- last pull that still listed the person
  updated_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (link_id, sip_id)
);

CREATE INDEX IF NOT EXISTS idx_hrms_people_user ON public.hrms_people (user_id) WHERE user_id IS NOT NULL;

COMMENT ON TABLE public.hrms_people IS
  'Roster + leave as the HRMS last reported it (mig 371), matched to CRM users by dialer id. A cache: the HRMS is the source of truth. Service-role only.';

CREATE TABLE IF NOT EXISTS public.hrms_events (
  id           text        PRIMARY KEY,                 -- the HRMS event id: a repeat delivery conflicts and is skipped
  link_id      uuid        REFERENCES public.outgoing_links(id) ON DELETE CASCADE,
  type         text        NOT NULL,
  delivery     text,
  occurred_at  timestamptz,
  payload      jsonb,
  received_at  timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_hrms_events_received ON public.hrms_events (received_at);

COMMENT ON TABLE public.hrms_events IS
  'Webhook inbox for events the HRMS sends (mig 371). Pruned after 30 days. Service-role only.';

ALTER TABLE public.hrms_people ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.hrms_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.hrms_people FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.hrms_events FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.hrms_people TO service_role;
GRANT ALL ON public.hrms_events TO service_role;

INSERT INTO schema_migrations (filename, note)
VALUES ('371_hrms_people_and_figures.sql', 'HRMS second step: per-link switches for agent figures / roster + leave / act on deactivation, hrms_people cache, hrms_events webhook inbox')
ON CONFLICT (filename) DO NOTHING;

NOTIFY pgrst, 'reload schema';
