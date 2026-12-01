-- Singleton: live-room chat prices. Seeded with the previous hard-coded global message price,
-- so deploying this changes nothing until an admin edits it.
CREATE TABLE "live_chat_config" (
    "id" INTEGER NOT NULL,
    "global_message_cost_coins" INTEGER NOT NULL DEFAULT 10000,
    "updated_at" TIMESTAMP(3) NOT NULL,
    "updated_by_user_id" UUID,

    CONSTRAINT "live_chat_config_pkey" PRIMARY KEY ("id")
);

INSERT INTO "live_chat_config" ("id", "global_message_cost_coins", "updated_at")
VALUES (1, 10000, CURRENT_TIMESTAMP);
