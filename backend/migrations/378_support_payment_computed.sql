-- 378: Payment (Support) as a computed field on sales, so the compliance Sales
-- list can SORT on it in the database (the list is paged).
--
-- Same shape as 377 (support_days): a function taking the table's row type is
-- a PostgREST computed field. 'Y' = the support desk marked the payment as
-- charged (support_payment_charged.charged), else 'N' -- the rule
-- GET /compliance/sales prints. Additive only. Nothing is stored.
-- No SET search_path, for the reason given in 377 (it blocks inlining).

CREATE OR REPLACE FUNCTION public.support_payment_yn(s public.sales)
RETURNS text
LANGUAGE sql
STABLE
AS $$
  SELECT CASE WHEN EXISTS (SELECT 1 FROM public.support_payment_charged c
                            WHERE c.sale_id = s.id AND c.charged)
              THEN 'Y' ELSE 'N' END
$$;

REVOKE ALL ON FUNCTION public.support_payment_yn(public.sales) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.support_payment_yn(public.sales) TO service_role;

NOTIFY pgrst, 'reload schema';
