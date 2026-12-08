-- Host Invitation Bonus: admin-editable reward per task ({ "<task key>": "<points>" }).
-- NULL = every task pays its code default (src/config/host-invitation.ts).
ALTER TABLE "host_invitation_config" ADD COLUMN "task_rewards" JSONB;
