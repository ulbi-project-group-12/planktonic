-- Mentions (UL-234): one row per person a message names with <@userId>, written in the message's
-- insert transaction. (user_id, channel_id, seq) serves "mentions above lastReadSeq" (UL-236).
-- CreateEnum
CREATE TYPE "mention_kind" AS ENUM ('USER');

-- CreateTable
CREATE TABLE "mentions" (
    "id" UUID NOT NULL DEFAULT uuidv7(),
    "user_id" UUID NOT NULL,
    "message_id" UUID NOT NULL,
    "channel_id" UUID NOT NULL,
    "seq" BIGINT NOT NULL,
    "kind" "mention_kind" NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "mentions_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "mentions_user_id_channel_id_seq_idx" ON "mentions"("user_id", "channel_id", "seq");

-- CreateIndex
CREATE INDEX "mentions_channel_id_idx" ON "mentions"("channel_id");

-- CreateIndex
CREATE UNIQUE INDEX "mentions_message_id_user_id_key" ON "mentions"("message_id", "user_id");

-- AddForeignKey
ALTER TABLE "mentions" ADD CONSTRAINT "mentions_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "mentions" ADD CONSTRAINT "mentions_message_id_fkey" FOREIGN KEY ("message_id") REFERENCES "messages"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "mentions" ADD CONSTRAINT "mentions_channel_id_fkey" FOREIGN KEY ("channel_id") REFERENCES "channels"("id") ON DELETE CASCADE ON UPDATE CASCADE;

