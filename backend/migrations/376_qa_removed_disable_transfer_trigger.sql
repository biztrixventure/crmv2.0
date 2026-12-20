-- 376: QA v1 + v2 were removed from the CRM on 2026-12-20 (QA runs in its own
-- app). The application no longer records dialer calls for QA, and this was
-- the one database trigger still doing it: every new transfer inserted a
-- qa2_call row (fn_qa2_transfer_to_tra).
--
-- DISABLED, not dropped. No table, row or function is removed: every qa_* and
-- qa2_* table keeps its data. To bring it back:
--   ALTER TABLE public.transfers ENABLE TRIGGER trg_qa2_transfer_to_tra;

ALTER TABLE public.transfers DISABLE TRIGGER trg_qa2_transfer_to_tra;

INSERT INTO schema_migrations (filename, note)
VALUES ('376_qa_removed_disable_transfer_trigger.sql',
        'QA removed from the CRM: transfers no longer insert a qa2_call row (trigger disabled, nothing dropped)')
ON CONFLICT (filename) DO NOTHING;
