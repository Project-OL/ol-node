-- Account deletion: ONE grace period (default 45 days, admin-configurable).
-- Logging in at any time before deletion_at cancels the deletion, so grace == deletion window.

ALTER TABLE "account_deletion_config" ALTER COLUMN "grace_period_days" SET DEFAULT 45;

-- Keep the stored singleton consistent: the deletion period is the one period.
UPDATE "account_deletion_config"
SET "grace_period_days" = "deletion_period_days"
WHERE "grace_period_days" <> "deletion_period_days";

-- Open schedules: the PIN-cancel window now runs to deletion_at as well.
UPDATE "account_deletions"
SET "deactivation_until" = "deletion_at"
WHERE "is_cancelled" = false
  AND "is_deleted" = false
  AND "deactivation_until" <> "deletion_at";
