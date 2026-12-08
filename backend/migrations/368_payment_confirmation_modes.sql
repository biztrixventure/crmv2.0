-- ============================================================================
-- 368 -- the payment confirmation is not only a card.
--
-- 367 stored a card number + expiry. A customer may also pay from a bank
-- account (routing number + account number) or by a mode the superadmin adds
-- in Business Rules -> Payment Confirmation (Cheque, Zelle ...), which carries
-- free-text details and no number at all.
--
--   kind            card | bank | other      -- which boxes the row has
--   method_key      the mode's key in business_config `sales.payment_confirm`
--   method_label    its label AS IT WAS when the sale was keyed (a mode can be
--                   renamed or removed later; the record must still read)
--   routing_number  bank only. In the clear on purpose: it names a bank, it is
--                   printed on every cheque, and it identifies nobody.
--   payment_details other only.
--
-- The secret number stays in `card_enc` whichever it is (card number or bank
-- account number), with its last four in `card_last4`. The columns keep their
-- first names because the backend already deployed writes them.
--
-- ADDITIVE ONLY: every existing row and every insert from the previous build
-- is a card and satisfies the new check as it stands.
-- ============================================================================

ALTER TABLE sale_card_confirmations
  ADD COLUMN IF NOT EXISTS kind            text NOT NULL DEFAULT 'card',
  ADD COLUMN IF NOT EXISTS method_key      text,
  ADD COLUMN IF NOT EXISTS method_label    text,
  ADD COLUMN IF NOT EXISTS routing_number  text,
  ADD COLUMN IF NOT EXISTS payment_details text;

ALTER TABLE sale_card_confirmations
  ALTER COLUMN billing_same DROP NOT NULL,
  ALTER COLUMN card_enc     DROP NOT NULL,
  ALTER COLUMN key_id       DROP NOT NULL,
  ALTER COLUMN card_last4   DROP NOT NULL,
  ALTER COLUMN exp_month    DROP NOT NULL,
  ALTER COLUMN exp_year     DROP NOT NULL;

ALTER TABLE sale_card_confirmations DROP CONSTRAINT IF EXISTS sale_card_confirmations_kind_check;
ALTER TABLE sale_card_confirmations ADD CONSTRAINT sale_card_confirmations_kind_check CHECK (
     (kind = 'card'  AND card_enc IS NOT NULL AND key_id IS NOT NULL AND card_last4 IS NOT NULL
                     AND exp_month IS NOT NULL AND exp_year IS NOT NULL AND billing_same IS NOT NULL)
  OR (kind = 'bank'  AND card_enc IS NOT NULL AND key_id IS NOT NULL AND card_last4 IS NOT NULL
                     -- IS NOT NULL first: `NULL ~ '...'` is NULL, and a CHECK passes on NULL.
                     AND routing_number IS NOT NULL AND routing_number ~ '^[0-9]{9}$')
  OR (kind = 'other' AND card_enc IS NULL AND payment_details IS NOT NULL)
);
