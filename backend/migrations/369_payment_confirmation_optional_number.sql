-- ============================================================================
-- 369 -- a payment mode whose number the closer may skip.
--
-- Business Rules -> Payment Confirmation gained a switch per payment mode:
-- "Closer may answer No" (on for every mode unless a superadmin unticks it).
-- With it on, the popup first asks "Do you have the card details to enter?"
-- -- Yes brings the usual boxes, No sends the sale with nothing else entered.
--
--   number_given   true  = the row is a full confirmation (every row before
--                          369, and every row from the previous build)
--                  false = the closer answered No: the mode is recorded, and
--                          nothing else. No name question, no number.
--
-- `name_same` loses NOT NULL because a "No" row was never asked it; the CHECK
-- still demands it on every row that does carry details.
--
-- ADDITIVE ONLY: every existing row has number_given = true and a name_same,
-- and satisfies the new check exactly as it satisfied 368's.
-- ============================================================================

ALTER TABLE sale_card_confirmations
  ADD COLUMN IF NOT EXISTS number_given boolean NOT NULL DEFAULT true;

ALTER TABLE sale_card_confirmations
  ALTER COLUMN name_same DROP NOT NULL;

ALTER TABLE sale_card_confirmations DROP CONSTRAINT IF EXISTS sale_card_confirmations_kind_check;
ALTER TABLE sale_card_confirmations ADD CONSTRAINT sale_card_confirmations_kind_check CHECK (
     (number_given = false AND card_enc IS NULL AND card_last4 IS NULL
                     AND routing_number IS NULL AND payment_details IS NULL)
  OR (number_given = true AND name_same IS NOT NULL AND (
          (kind = 'card'  AND card_enc IS NOT NULL AND key_id IS NOT NULL AND card_last4 IS NOT NULL
                          AND exp_month IS NOT NULL AND exp_year IS NOT NULL AND billing_same IS NOT NULL)
       OR (kind = 'bank'  AND card_enc IS NOT NULL AND key_id IS NOT NULL AND card_last4 IS NOT NULL
                          -- IS NOT NULL first: `NULL ~ '...'` is NULL, and a CHECK passes on NULL.
                          AND routing_number IS NOT NULL AND routing_number ~ '^[0-9]{9}$')
       OR (kind = 'other' AND card_enc IS NULL AND payment_details IS NOT NULL)
     ))
);
