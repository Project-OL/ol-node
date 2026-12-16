-- What the app's invitee table "Earning" column shows (GET /invitation/invitees `earnings`):
-- INVITEE_RECEIVED = the invitee's own gift / call receiving since signup (original meaning),
-- INVITER_REWARD   = the points the inviter has been paid for that invitee.
-- Constant default: metadata-only ADD COLUMN, no table rewrite.
ALTER TABLE "host_invitation_config"
  ADD COLUMN "app_earnings_column" TEXT NOT NULL DEFAULT 'INVITEE_RECEIVED';
