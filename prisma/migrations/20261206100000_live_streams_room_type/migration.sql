-- Party rooms (docs/context/PARTY_ROOM_PLAN.md): one live_streams row per room, typed.
-- ADD COLUMN with a constant default is metadata-only on PostgreSQL 11+ (no table rewrite).
ALTER TABLE "live_streams" ADD COLUMN "room_type" VARCHAR(16) NOT NULL DEFAULT 'VIDEO';
ALTER TABLE "live_streams" ADD COLUMN "seat_count" SMALLINT;

CREATE INDEX "live_streams_is_live_room_type_idx" ON "live_streams"("is_live", "room_type");
