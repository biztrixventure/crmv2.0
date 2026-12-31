-- 381_replaced_policies_counted_again.sql
-- Manager counts are the compliance counts: a replaced (superseded) policy is
-- counted again. This UNDOES mig 380, by the operator's decision (2027-01-01).
--
-- Mig 380 left out every sale with superseded_at set, so Company Reports
-- matched the HRMS (one closer: 35 instead of 36 for December 2026). The
-- manager screens then showed fewer sales than Compliance -> Sales, which
-- counts every row: 499 approved sales fewer all time, 4 in December. And 207
-- of those 499 had a replacement that was later cancelled or deleted, so that
-- deal was counted nowhere. The operator chose one number on every CRM screen.
--
-- After this: a CRM count leaves out un-charged post-dates only
-- (utils/countableSales.js). The HRMS push (utils/hrmsSync.js,
-- utils/hrmsMetrics.js) is NOT changed and still leaves replaced policies out,
-- so the CRM and the HRMS differ by the replaced policies again.
--
-- The two functions mig 380 patched are patched back in place: its one added
-- line is removed from each. A block does nothing if the line is not there.

DO $do$
DECLARE
  v_def  text;
  v_line text := E'       AND s.superseded_at IS NULL\n';
BEGIN
  SELECT pg_get_functiondef(p.oid) INTO v_def
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'public' AND p.proname = 'app_company_agent_report';
  IF v_def IS NULL THEN RAISE EXCEPTION '381: app_company_agent_report not found'; END IF;
  v_def := replace(v_def, E'\r\n', E'\n');
  IF position(v_line IN v_def) = 0 THEN
    RAISE NOTICE '381: app_company_agent_report does not carry the mig 380 line';
  ELSE
    EXECUTE replace(v_def, v_line, '');
  END IF;
END
$do$;

DO $do$
DECLARE
  v_def  text;
  v_line text := E'\n      AND superseded_at IS NULL';
BEGIN
  SELECT pg_get_functiondef(p.oid) INTO v_def
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'public' AND p.proname = 'compliance_company_kpis';
  IF v_def IS NULL THEN RAISE EXCEPTION '381: compliance_company_kpis not found'; END IF;
  v_def := replace(v_def, E'\r\n', E'\n');
  IF position(v_line IN v_def) = 0 THEN
    RAISE NOTICE '381: compliance_company_kpis does not carry the mig 380 line';
  ELSE
    EXECUTE replace(v_def, v_line, '');
  END IF;
END
$do$;
