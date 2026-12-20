-- 375: three indexes for qa2_call lookups that were scanning the whole table
-- (416k rows, 1.3 GB). Found 2026-12-20 from pg_stat_statements; each was
-- re-measured with EXPLAIN ANALYZE before and after.
--
--   sale -> its QA calls        (company_id = ? AND sale_id = ANY ?)   3,777 ms -> 0.5 ms
--   hangup twin by phone        (customer_phone = ? AND leg = ? AND call_at range,
--                                hangup_label IS NOT NULL)             1,951 ms -> 0.1 ms
--   calls still waiting for a hangup reason
--                               (hangup_label IS NULL AND hangup_status IS NULL,
--                                call_at range) -- the poller's SELECT and UPDATE
--                                                                        70 ms -> 1.5 ms
--
-- Additive only: no column, row or existing index is touched.
-- CONCURRENTLY never blocks the dialer's inserts, but it cannot run inside a
-- transaction: run each statement on its own.

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_qa2_call_sale
  ON public.qa2_call (sale_id) WHERE sale_id IS NOT NULL;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_qa2_call_hangup_pending
  ON public.qa2_call (call_at DESC) WHERE hangup_label IS NULL AND hangup_status IS NULL;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_qa2_call_custphone_twin
  ON public.qa2_call (customer_phone, leg, call_at) WHERE hangup_label IS NOT NULL;

INSERT INTO schema_migrations (filename, note)
VALUES ('375_qa2_call_hot_indexes.sql',
        'qa2_call: indexes for sale lookup, hangup twin by phone, and calls waiting for a hangup reason')
ON CONFLICT (filename) DO NOTHING;
