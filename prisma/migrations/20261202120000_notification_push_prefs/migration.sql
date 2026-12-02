-- New message notification screen: message push master switch + live room opening alerts.
-- Constant defaults: metadata-only column adds (no table rewrite).
ALTER TABLE "user_settings" ADD COLUMN IF NOT EXISTS "message_push_enabled" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "user_settings" ADD COLUMN IF NOT EXISTS "live_open_alert" BOOLEAN NOT NULL DEFAULT true;

-- Push delivery logs for the live-open alert fan-out.
ALTER TYPE "PushDeliverySource" ADD VALUE IF NOT EXISTS 'LIVE_OPEN';
