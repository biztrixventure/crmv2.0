-- ============================================================================
-- 367 -- what the closer confirmed about the card, at the moment of the sale.
--
-- Before a sale is sent to compliance the closer answers three things:
--   1. Is the name on the card the customer's own name?
--   2. Is the mailing address the card's billing address?
--   3. The card number and its expiry date.  NEVER the CVV -- there is no
--      column for it and the API refuses one.
--
-- It lives in its OWN table, not on `sales`:
--   * `sales` is read by every role, exported, audited row-by-row
--     (field_audit_log snapshots) and copied to transfers. None of that may
--     ever carry a card number.
--   * The closer who typed it never reads it back. Only compliance, the
--     support desk (agent + support manager) and a superadmin do, through the
--     backend, and every look at the full number is logged below.
--
-- The number is stored ENCRYPTED (AES-256-GCM, done in the backend --
-- utils/cardConfirm.js). `card_last4` + `card_brand` are in the clear so a
-- screen can say "Visa ending 4242" without decrypting anything.
--
-- Service-role only: RLS on, no policies, every grant revoked.
-- ============================================================================

CREATE TABLE IF NOT EXISTS sale_card_confirmations (
  sale_id         uuid PRIMARY KEY REFERENCES sales(id) ON DELETE CASCADE,
  name_same       boolean NOT NULL,
  name_on_card    text,                       -- only when name_same = false
  billing_same    boolean NOT NULL,
  billing_address text,                       -- only when billing_same = false
  card_enc        text NOT NULL,              -- v1.<iv>.<tag>.<ciphertext>, base64
  key_id          text NOT NULL,              -- which key locked it: env | db
  card_last4      text NOT NULL CHECK (card_last4 ~ '^[0-9]{4}$'),
  card_brand      text,
  exp_month       smallint NOT NULL CHECK (exp_month BETWEEN 1 AND 12),
  exp_year        smallint NOT NULL CHECK (exp_year BETWEEN 2000 AND 2100),
  confirmed_by    uuid,
  created_at      timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE sale_card_confirmations ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON sale_card_confirmations FROM anon, authenticated, public;

-- Every time somebody opens the FULL number. No foreign key on purpose: the
-- log outlives the sale.
CREATE TABLE IF NOT EXISTS sale_card_views (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  sale_id     uuid NOT NULL,
  viewer_id   uuid NOT NULL,
  viewer_role text,
  viewed_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_sale_card_views_sale ON sale_card_views (sale_id, viewed_at DESC);

ALTER TABLE sale_card_views ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON sale_card_views FROM anon, authenticated, public;
