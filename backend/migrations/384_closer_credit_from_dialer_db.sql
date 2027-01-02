-- 384: closer credit from the dialer's own call log
--
-- The closer of a transfer is normally set by the dialer's disposition webhook.
-- When that webhook does not arrive, or arrives with a dialer id that is on no
-- CRM user, the transfer has no closer and the closer's report is short.
-- utils/closerCreditDb.js reads the dialer's call log (vicidial_closer_log,
-- READ ONLY, through the database login added by mig 383) and fills the closer
-- on transfers that have none.
--
-- Every fill is recorded here, so it can be listed and undone by id.
-- The table was first made by hand on 2027-01-01 for the recording-based
-- recovery (rows with source = 'recording'); this file records its definition.
-- Additive only. Safe to run again.

create table if not exists public.transfers_closer_recovery_382 (
  transfer_id     uuid primary key,
  closer_id       uuid not null,
  dialer_agent    text not null,
  box_id          text,
  recording_start text,          -- the call's start as the dialer wrote it (box time)
  distance_sec    integer,       -- seconds between the transfer and that call (0 = inside it)
  prev_status     text,          -- the transfer's status before the fill
  applied_at      timestamptz not null default now()
);

-- Where the match came from: 'recording' (recording_lookup, the first recovery)
-- or 'closer_log' (the dialer database).
alter table public.transfers_closer_recovery_382
  add column if not exists source text not null default 'recording';

alter table public.transfers_closer_recovery_382 enable row level security;
revoke all on public.transfers_closer_recovery_382 from anon, authenticated;

-- To undo one fill (by id, never by rule):
--   update transfers t
--      set assigned_closer_id = null, assigned_to = null,
--          status = coalesce(r.prev_status, t.status)
--     from transfers_closer_recovery_382 r
--    where r.transfer_id = t.id and t.id = '<transfer id>'
--      and t.assigned_closer_id = r.closer_id;
