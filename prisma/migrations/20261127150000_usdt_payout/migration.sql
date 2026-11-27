-- USDT withdrawals for agents (2026-11-27). Additive: nullable columns, and payout_kind with a
-- DB default. Live-server maps user_payment_methods but not these columns.
ALTER TABLE "user_payment_methods"
  ADD COLUMN "crypto_address" VARCHAR(128),
  ADD COLUMN "crypto_network" VARCHAR(16),
  ADD COLUMN "crypto_address_changed_at" TIMESTAMP(3);

ALTER TABLE "epay_payout_orders"
  ADD COLUMN "payout_kind" VARCHAR(10) NOT NULL DEFAULT 'EPAY',
  ADD COLUMN "chain_type" VARCHAR(32);
