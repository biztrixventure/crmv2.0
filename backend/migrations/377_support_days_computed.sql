-- 377: Days (Support) as a computed field on sales, so the compliance Sales
-- list can SORT and FILTER on it in the database (the list is paged).
--
-- PostgREST treats a function taking the table's row type as a computed field:
-- it can be ordered and filtered like a column, and is NOT part of select=*.
--
-- The rule is the support desk's First Monthly "Days" column, and must stay in
-- step with daysInfo() in frontend/src/components/Support/FirstMonthly.jsx and
-- with GET /compliance/sales in backend/routes/compliance.js:
--   payment charged by support (Y)            -> NULL
--   1st Monthly Status Approved               -> policy date to the day it
--                                                became Approved (US Eastern)
--   1st Monthly Status declined               -> policy date to today (ET)
--   no status / Cancelled / Other / retired   -> NULL
-- Additive only. Nothing is stored.

CREATE OR REPLACE FUNCTION public.support_days(s public.sales)
RETURNS integer
LANGUAGE sql
STABLE
-- No SET search_path: it stops the planner inlining the function (2.1 s vs
-- 0.26 s over 9,300 sales). Every name inside is schema-qualified instead.
AS $$
  SELECT CASE
    WHEN s.sale_date IS NULL THEN NULL
    WHEN EXISTS (SELECT 1 FROM public.support_payment_charged c
                  WHERE c.sale_id = s.id AND c.charged) THEN NULL
    ELSE (
      SELECT CASE
        WHEN st.result IS NULL OR st.result = '' THEN NULL
        WHEN st.result IN ('approved', 'authorized') THEN
          CASE WHEN st.done_at IS NULL THEN NULL
               ELSE GREATEST(0, (st.done_at AT TIME ZONE 'America/New_York')::date - s.sale_date) END
        WHEN st.result IN ('refund_request', 'other', 'file_closed', 'rescheduled', 'cancelled', 'no_response') THEN NULL
        ELSE GREATEST(0, (now() AT TIME ZONE 'America/New_York')::date - s.sale_date)
      END
      FROM public.first_monthly_steps st
      WHERE st.sale_id = s.id AND st.step = 'final'
      LIMIT 1
    )
  END
$$;

REVOKE ALL ON FUNCTION public.support_days(public.sales) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.support_days(public.sales) TO service_role;
