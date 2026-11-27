-- USDT pay-in for agents' trading top-ups + admin decisions on held orders (2026-11-27).
-- Additive: nullable columns, and pay_currency with a DB default so any writer that does not
-- know it (Live-server maps this table) still inserts USD orders.
ALTER TABLE "coin_trading_topup_orders"
  ADD COLUMN "pay_currency" VARCHAR(10) NOT NULL DEFAULT 'USD',
  ADD COLUMN "chain_name" VARCHAR(32),
  ADD COLUMN "deposit_address" VARCHAR(128),
  ADD COLUMN "pay_amount" DECIMAL(18,6),
  ADD COLUMN "expires_at" TIMESTAMP(3),
  ADD COLUMN "txid" VARCHAR(128),
  ADD COLUMN "review_decision" VARCHAR(20),
  ADD COLUMN "review_credit_units" BIGINT,
  ADD COLUMN "review_paid_usd" DECIMAL(18,2),
  ADD COLUMN "review_note" TEXT,
  ADD COLUMN "reviewed_by_admin_id" VARCHAR(64),
  ADD COLUMN "reviewed_at" TIMESTAMP(3);
