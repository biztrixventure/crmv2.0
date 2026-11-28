-- ============================================================================
-- 360 -- a closer's corrections reach the fronter's card
--
-- A fronter keys a transfer; the closer who takes the call corrects the name,
-- the vehicle, the address on the SALE. The fronter's dashboard reads the
-- TRANSFER (form_data), which nobody updated -- so the fronter kept looking at
-- the details they got wrong, on a sale that was already approved.
-- (Reported 2026-11-29: the transfer still carried the fronter's name and
-- vehicle while the approved sale carried the closer's corrected ones.)
--
-- Sales are written from many doors (closer form, compliance edit, bulk
-- upload, resell), so the rule lives here, not in a route.
--
-- Rules:
--   * Only keys the transfer ALREADY has are touched; the sale's own fields
--     (plan, payments, reference no) never leak onto the transfer.
--   * A blank on the sale is "no news", never "clear this field".
--   * Phone keys are never synced: the phone is the lead's identity
--     (normalized_phone, customer_uuid, dedup).
--   * Vehicle keys sync only while this is the transfer's ONLY sale. With two
--     cars (or a resell) on one transfer there is no single right vehicle.
--   * What the fronter originally typed is kept under
--     form_data.fronter_original, first value wins, so QA can still see it.
--   * Never blocks a sale write.
-- ============================================================================

CREATE OR REPLACE FUNCTION public.fn_sale_sync_transfer_details()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  t_fd  jsonb;
  s_fd  jsonb;
  patch jsonb := '{}'::jsonb;
  orig  jsonb := '{}'::jsonb;
  k     text;
  v     jsonb;
  sole  boolean;
  nm    text;
BEGIN
  IF NEW.transfer_id IS NULL THEN RETURN NEW; END IF;

  SELECT form_data INTO t_fd FROM transfers WHERE id = NEW.transfer_id;
  IF t_fd IS NULL OR jsonb_typeof(t_fd) <> 'object' THEN RETURN NEW; END IF;

  s_fd := CASE WHEN jsonb_typeof(NEW.form_data) = 'object' THEN NEW.form_data ELSE '{}'::jsonb END;
  sole := NOT EXISTS (SELECT 1 FROM sales WHERE transfer_id = NEW.transfer_id AND id <> NEW.id);

  FOR k, v IN SELECT key, value FROM jsonb_each(s_fd) LOOP
    CONTINUE WHEN NOT (t_fd ? k);
    CONTINUE WHEN jsonb_typeof(v) IN ('object', 'array', 'null');
    CONTINUE WHEN btrim(v #>> '{}') = '';
    CONTINUE WHEN k ~* '(phone|cli_number)' OR k IN ('customer_name', 'fronter_original');
    CONTINUE WHEN NOT sole AND k ~* '^(car|miles|mileage|vin)';
    CONTINUE WHEN lower(btrim(coalesce(t_fd ->> k, ''))) = lower(btrim(v #>> '{}'));
    patch := patch || jsonb_build_object(k, v);
    orig  := orig  || jsonb_build_object(k, t_fd -> k);
  END LOOP;

  -- The card's headline reads form_data.customer_name first. The sale's COLUMN
  -- is the corrected name; the sale's own form_data.customer_name is a stale
  -- copy of the transfer's and must not be trusted here.
  nm := btrim(coalesce(NEW.customer_name, ''));
  IF nm <> '' AND lower(nm) <> lower(btrim(coalesce(t_fd ->> 'customer_name', ''))) THEN
    patch := patch || jsonb_build_object('customer_name', nm);
    IF t_fd ? 'customer_name' THEN
      orig := orig || jsonb_build_object('customer_name', t_fd -> 'customer_name');
    END IF;
  END IF;

  IF patch = '{}'::jsonb THEN RETURN NEW; END IF;

  UPDATE transfers
     SET form_data = form_data || patch
                     || jsonb_build_object('fronter_original',
                          orig || coalesce(form_data -> 'fronter_original', '{}'::jsonb))
   WHERE id = NEW.transfer_id;

  RETURN NEW;
EXCEPTION WHEN OTHERS THEN
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.fn_sale_sync_transfer_details() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_sale_sync_transfer_details ON public.sales;
CREATE TRIGGER trg_sale_sync_transfer_details
  AFTER INSERT OR UPDATE OF customer_name, form_data, transfer_id ON public.sales
  FOR EACH ROW EXECUTE FUNCTION public.fn_sale_sync_transfer_details();
