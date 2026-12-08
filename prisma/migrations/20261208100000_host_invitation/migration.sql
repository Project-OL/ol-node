-- Host Invitation Bonus (inviter earns up to 200,000 points per invited host).
-- Docs: docs/flow-md/host-invitation-flow.md

-- CreateEnum
CREATE TYPE "HostInvitationStatus" AS ENUM ('ACTIVE', 'COMPLETED', 'INELIGIBLE', 'VOID');

-- AlterEnum
ALTER TYPE "PointTxType" ADD VALUE 'HOST_INVITATION_REWARD';

-- CreateTable
CREATE TABLE "host_invitations" (
    "invitee_user_id" UUID NOT NULL,
    "inviter_user_id" UUID NOT NULL,
    "invite_code" VARCHAR(32) NOT NULL,
    "status" "HostInvitationStatus" NOT NULL DEFAULT 'ACTIVE',
    "status_reason" VARCHAR(64),
    "status_changed_at" TIMESTAMP(3),
    "status_changed_by" UUID,
    "invitee_device_id" VARCHAR(255),
    "bound_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "face_verified" BOOLEAN NOT NULL DEFAULT false,
    "live_seconds_capped" BIGINT NOT NULL DEFAULT 0,
    "received_points" BIGINT NOT NULL DEFAULT 0,
    "rewards_paid_count" INTEGER NOT NULL DEFAULT 0,
    "points_paid" BIGINT NOT NULL DEFAULT 0,
    "evaluated_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "host_invitations_pkey" PRIMARY KEY ("invitee_user_id")
);

-- CreateTable
CREATE TABLE "host_invitation_rewards" (
    "invitee_user_id" UUID NOT NULL,
    "task" VARCHAR(32) NOT NULL,
    "inviter_user_id" UUID NOT NULL,
    "points_amount" BIGINT NOT NULL,
    "progress_value" BIGINT NOT NULL,
    "ledger_entry_id" UUID NOT NULL,
    "paid_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "host_invitation_rewards_pkey" PRIMARY KEY ("invitee_user_id","task")
);

-- CreateTable
CREATE TABLE "host_invitation_config" (
    "id" INTEGER NOT NULL DEFAULT 1,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "live_daily_cap_minutes" INTEGER NOT NULL DEFAULT 180,
    "updated_at" TIMESTAMP(3) NOT NULL,
    "updated_by_admin_id" TEXT,

    CONSTRAINT "host_invitation_config_pkey" PRIMARY KEY ("id")
);

-- Off until an admin turns it on (invitations are still recorded at signup).
INSERT INTO "host_invitation_config" ("id", "updated_at")
VALUES (1, CURRENT_TIMESTAMP);

-- CreateIndex
CREATE INDEX "host_invitations_inviter_user_id_bound_at_idx" ON "host_invitations"("inviter_user_id", "bound_at" DESC);

-- CreateIndex (invitee ranking: GET /invitation/invitees?sort=rewards)
CREATE INDEX "host_invitations_inviter_user_id_points_paid_invitee_user_id_idx" ON "host_invitations"("inviter_user_id", "points_paid" DESC, "invitee_user_id" DESC);

-- CreateIndex
CREATE INDEX "host_invitations_status_idx" ON "host_invitations"("status");

-- CreateIndex
CREATE INDEX "host_invitations_invitee_device_id_idx" ON "host_invitations"("invitee_device_id");

-- CreateIndex
CREATE INDEX "host_invitation_rewards_inviter_user_id_paid_at_idx" ON "host_invitation_rewards"("inviter_user_id", "paid_at" DESC);

-- AddForeignKey
ALTER TABLE "host_invitations" ADD CONSTRAINT "host_invitations_invitee_user_id_fkey" FOREIGN KEY ("invitee_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "host_invitations" ADD CONSTRAINT "host_invitations_inviter_user_id_fkey" FOREIGN KEY ("inviter_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "host_invitation_rewards" ADD CONSTRAINT "host_invitation_rewards_invitee_user_id_fkey" FOREIGN KEY ("invitee_user_id") REFERENCES "host_invitations"("invitee_user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "host_invitation_rewards" ADD CONSTRAINT "host_invitation_rewards_inviter_user_id_fkey" FOREIGN KEY ("inviter_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "host_invitation_rewards" ADD CONSTRAINT "host_invitation_rewards_ledger_entry_id_fkey" FOREIGN KEY ("ledger_entry_id") REFERENCES "point_ledger_entries"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

