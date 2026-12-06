-- Party rooms phase 2: timed-seat time (seats 2-4, face-verified females, present + mic unmuted).
-- Written only by Live-server; read by the Normal Host basic reward. Additive.

-- One row per closed counted interval. id = Live-server accrual id (idempotency: a retried
-- write inserts nothing and adds nothing to the daily total).
CREATE TABLE "party_seat_segments" (
    "id" UUID NOT NULL,
    "stream_id" VARCHAR(64) NOT NULL,
    "user_id" UUID NOT NULL,
    "seat_index" SMALLINT NOT NULL,
    "started_at" TIMESTAMPTZ(3) NOT NULL,
    "ended_at" TIMESTAMPTZ(3) NOT NULL,
    "seconds" INTEGER NOT NULL,
    "reward_day" DATE NOT NULL,
    "end_reason" VARCHAR(32) NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "party_seat_segments_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "party_seat_segments_user_id_reward_day_idx" ON "party_seat_segments"("user_id", "reward_day");
CREATE INDEX "party_seat_segments_stream_id_idx" ON "party_seat_segments"("stream_id");

-- Per user per UTC day: what rewards read.
CREATE TABLE "party_seat_daily" (
    "user_id" UUID NOT NULL,
    "reward_day" DATE NOT NULL,
    "seconds" INTEGER NOT NULL DEFAULT 0,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "party_seat_daily_pkey" PRIMARY KEY ("user_id", "reward_day")
);
