-- 380_superseded_not_counted.sql
-- A replaced policy is not a second sale.
--
-- When a new closed_won policy lands on a VIN, the reconcile trigger (mig 091)
-- stamps superseded_at / superseded_by on the policy it replaces. Both rows
-- stay closed_won, so a count that only left out post-dates counted the one
-- deal twice. Reported 2026-12-31: Company Reports 36 sales for a closer, the
-- HRMS 35. The extra one was a December policy replaced eleven days later on
-- the same car by the same closer.
--
-- The test is the one utils/hrmsSync.js uses: superseded_at IS NULL. The same
-- test in JS is utils/countableSales.js. Keep them the same.
--
-- Two functions are patched IN PLACE (the mig 370 way): one line is added to
-- the text of the live function, so nothing else in it can drift from a
-- retyped copy. Each block raises if the line it expects is not there, and
-- does nothing if the function already has the fix.
--
--   app_company_agent_report   Company Reports (and, through it,
--                              app_company_report_overview). The line goes on
--                              s_all, the one set every sales figure is built
--                              from: Sales, Still active, Cancelled, In review,
--                              Resells, Post-dates, every amount, the daily
--                              series. The transfer-conversion set (xs: "does
--                              this transfer have a sale") is NOT changed: a
--                              transfer whose policy was later replaced did
--                              convert.
--   compliance_company_kpis    the compliance company cards.
--
-- Cancelled sales and sales in review are counted exactly as before.

DO $do$
DECLARE
  v_def  text;
  v_old  text := E'     WHERE s.sale_date BETWEEN p_from AND p_to\n';
  v_new  text := E'     WHERE s.sale_date BETWEEN p_from AND p_to\n       AND s.superseded_at IS NULL\n';
BEGIN
  SELECT pg_get_functiondef(p.oid) INTO v_def
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'public' AND p.proname = 'app_company_agent_report';
  IF v_def IS NULL THEN RAISE EXCEPTION '380: app_company_agent_report not found'; END IF;
  v_def := replace(v_def, E'\r\n', E'\n');
  IF position(E'AND s.superseded_at IS NULL' IN v_def) > 0 THEN
    RAISE NOTICE '380: app_company_agent_report already leaves superseded sales out';
  ELSE
    IF position(v_old IN v_def) = 0 THEN
      RAISE EXCEPTION '380: the s_all WHERE line was not found in app_company_agent_report';
    END IF;
    EXECUTE replace(v_def, v_old, v_new);
  END IF;
END
$do$;

DO $do$
DECLARE
  v_def  text;
  v_old  text := '(p_sale_to   IS NULL OR sale_date <= p_sale_to)';
  v_new  text := E'(p_sale_to   IS NULL OR sale_date <= p_sale_to)\n      AND superseded_at IS NULL';
BEGIN
  SELECT pg_get_functiondef(p.oid) INTO v_def
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'public' AND p.proname = 'compliance_company_kpis';
  IF v_def IS NULL THEN RAISE EXCEPTION '380: compliance_company_kpis not found'; END IF;
  v_def := replace(v_def, E'\r\n', E'\n');
  IF position('AND superseded_at IS NULL' IN v_def) > 0 THEN
    RAISE NOTICE '380: compliance_company_kpis already leaves superseded sales out';
  ELSE
    IF position(v_old IN v_def) = 0 THEN
      RAISE EXCEPTION '380: the sale-date line was not found in compliance_company_kpis';
    END IF;
    EXECUTE replace(v_def, v_old, v_new);
  END IF;
END
$do$;
