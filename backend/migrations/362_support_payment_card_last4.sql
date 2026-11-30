-- ============================================================================
-- 362 -- the card's last four digits on an uploaded charge
--
-- 361 dropped the report's "Credit Card Last4" column. The operator asked for
-- it: when a charge is declined the agent has to tell the customer WHICH card
-- ("the one ending 0394"), and that is all these digits are for.
--
-- Four digits only, enforced here as well as in the parser: a full card number
-- can never land in this column, whatever a future report puts in that cell.
--
-- ADDITIVE ONLY.
-- ============================================================================
ALTER TABLE support_payment_txns
  ADD COLUMN IF NOT EXISTS card_last4 text NOT NULL DEFAULT '' CHECK (card_last4 ~ '^[0-9]{0,4}$');
