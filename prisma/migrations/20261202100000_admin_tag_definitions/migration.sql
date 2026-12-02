-- Admin-defined user tags (User Tags page). New table only; nothing reads it until the admin
-- page creates a tag, and users.admin_tags is unchanged.
CREATE TABLE "admin_tag_definitions" (
    "id" UUID NOT NULL,
    "value" VARCHAR(50) NOT NULL,
    "tag_key" VARCHAR(50) NOT NULL,
    "created_by_admin_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "admin_tag_definitions_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "admin_tag_definitions_tag_key_key" ON "admin_tag_definitions"("tag_key");
