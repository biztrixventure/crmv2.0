-- 382: keep the dialer id that came with a closer disposition.
--
-- A transfer is credited to a closer when the dialer's disposition arrives
-- carrying that closer's dialer id and the id is on a CRM profile. When the id
-- is missing or mistyped on the profile, the disposition was recorded but the
-- closer was not -- and the id itself was thrown away, so the transfer could
-- never be credited later. Two closers showed 23 and 40 transfers for December
-- 2026 against 300-490 for everyone else; 1,132 December transfers had a dialer
-- disposition and no closer.
--
-- transfers.closer_dispo_agent = the dialer id (uppercase) that set the last
-- closer disposition, written by applyCloserDispo. Once the id is put on a
-- profile, creditCloserDispoAgents (every 10 minutes, and right after a dialer
-- id is saved) credits every transfer still waiting on it.
--
-- Additive only. The backend retries without the column, so it may ship first.
-- Run the statements one at a time (CREATE INDEX CONCURRENTLY cannot run inside
-- a transaction).

ALTER TABLE public.transfers ADD COLUMN IF NOT EXISTS closer_dispo_agent text;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_transfers_closer_dispo_agent_open
  ON public.transfers (closer_dispo_agent)
  WHERE assigned_closer_id IS NULL AND closer_dispo_agent IS NOT NULL;

-- The dialer ids still waiting for a closer, with how many transfers each holds.
CREATE OR REPLACE FUNCTION public.app_uncredited_closer_agents()
RETURNS TABLE (agent text, transfers bigint, first_at timestamptz, last_at timestamptz)
LANGUAGE sql STABLE
SET search_path TO 'public'
AS $$
  SELECT t.closer_dispo_agent, count(*), min(t.created_at), max(t.created_at)
    FROM transfers t
   WHERE t.assigned_closer_id IS NULL
     AND t.closer_dispo_agent IS NOT NULL
   GROUP BY t.closer_dispo_agent
   ORDER BY count(*) DESC
$$;

REVOKE ALL ON FUNCTION public.app_uncredited_closer_agents() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.app_uncredited_closer_agents() TO service_role;
