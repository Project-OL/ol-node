-- Stable per-phone id (header X-Stable-Device-Id): survives app reinstall, unlike device_id.
CREATE TABLE "user_stable_devices" (
    "user_id" UUID NOT NULL,
    "stable_device_id" VARCHAR(128) NOT NULL,
    "first_seen_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_seen_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "user_stable_devices_pkey" PRIMARY KEY ("user_id","stable_device_id")
);

CREATE INDEX "user_stable_devices_stable_device_id_idx" ON "user_stable_devices"("stable_device_id");

ALTER TABLE "user_stable_devices" ADD CONSTRAINT "user_stable_devices_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Host Invitation: the signup phone's stable id.
ALTER TABLE "host_invitations" ADD COLUMN "invitee_stable_device_id" VARCHAR(128);
CREATE INDEX "host_invitations_invitee_stable_device_id_idx" ON "host_invitations"("invitee_stable_device_id");
