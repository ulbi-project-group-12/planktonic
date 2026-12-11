-- Read pointers for unread counts (UL-229, ADR-0003 "How seq works" §4). A separate table, not a
-- channel_members column: a PUBLIC channel has no member row, yet the whole project reads it.

-- CreateTable
CREATE TABLE "channel_read_states" (
    "user_id" UUID NOT NULL,
    "channel_id" UUID NOT NULL,
    "last_read_seq" BIGINT NOT NULL DEFAULT 0,
    "last_read_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "channel_read_states_pkey" PRIMARY KEY ("user_id","channel_id")
);

-- CreateIndex
CREATE INDEX "channel_read_states_channel_id_idx" ON "channel_read_states"("channel_id");

-- AddForeignKey
ALTER TABLE "channel_read_states" ADD CONSTRAINT "channel_read_states_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "channel_read_states" ADD CONSTRAINT "channel_read_states_channel_id_fkey" FOREIGN KEY ("channel_id") REFERENCES "channels"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Backfill: history written before unread counts existed counts as read, so the first deploy does
-- not light up every channel with its whole past. Readers are the project members of a PUBLIC
-- channel and the member rows of every other kind; an extra row for someone without access is
-- harmless (the API never shows it). Without a row, everything in a channel is unread.
INSERT INTO "channel_read_states" ("user_id", "channel_id", "last_read_seq")
SELECT pm."user_id", c."id", c."last_seq"
FROM "channels" c
JOIN "project_members" pm ON pm."project_id" = c."project_id"
WHERE c."type" = 'PUBLIC' AND c."last_seq" > 0
UNION
SELECT cm."user_id", c."id", c."last_seq"
FROM "channels" c
JOIN "channel_members" cm ON cm."channel_id" = c."id"
WHERE c."last_seq" > 0;
