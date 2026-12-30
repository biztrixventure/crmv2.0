-- 379_polls.sql
-- Polls: a question put to everyone, to roles, to companies or to named people
-- (the announcement audience), answered in a popup, with the result on the
-- admin side. Access is enforced in the Express route (service role); both
-- tables are RLS-on with no policies, like the other engagement tables.
--
-- options is the poll's own list: [{ id, label, image_url }]. An option's id
-- never changes once made, so a vote keeps pointing at it when the label is
-- edited. One row per person in poll_responses holds everything they did.

CREATE TABLE IF NOT EXISTS polls (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  question           text NOT NULL,
  description        text,
  image_url          text,
  options            jsonb NOT NULL DEFAULT '[]'::jsonb,
  allow_multiple     boolean NOT NULL DEFAULT false,
  max_choices        integer,
  allow_change       boolean NOT NULL DEFAULT true,
  allow_comment      boolean NOT NULL DEFAULT false,
  comment_label      text,
  anonymous          boolean NOT NULL DEFAULT false,
  results_visibility text NOT NULL DEFAULT 'after_vote'
                     CHECK (results_visibility IN ('always', 'after_vote', 'after_close', 'never')),
  show_voters        boolean NOT NULL DEFAULT true,
  required           boolean NOT NULL DEFAULT false,
  accent             text NOT NULL DEFAULT '#2563eb',
  button_label       text,
  thanks_text        text,
  target_type        text NOT NULL DEFAULT 'global'
                     CHECK (target_type IN ('global', 'role', 'users', 'company')),
  target_roles       text[],
  target_user_ids    uuid[],
  target_company_ids uuid[],
  starts_at          timestamptz,
  closes_at          timestamptz,
  reshow_hours       integer,
  is_active          boolean NOT NULL DEFAULT true,
  created_by         uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS poll_responses (
  poll_id      uuid NOT NULL REFERENCES polls(id) ON DELETE CASCADE,
  user_id      uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  option_ids   text[] NOT NULL DEFAULT '{}',
  comment      text,
  voted_at     timestamptz,
  dismissed_at timestamptz,
  updated_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (poll_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_poll_responses_user ON poll_responses (user_id);

ALTER TABLE polls ENABLE ROW LEVEL SECURITY;
ALTER TABLE poll_responses ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON polls FROM anon, authenticated;
REVOKE ALL ON poll_responses FROM anon, authenticated;
