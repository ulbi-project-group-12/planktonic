-- Thread replies (UL-242, ADR-0003 decision 9 and Р-3). A reply is a message of the same channel
-- with `parent_id` pointing at its root and its own gapless `thread_seq`; it takes no channel `seq`,
-- so the channel feed, `last_seq` and unread counts never see it.

-- AlterTable
ALTER TABLE "messages"
    ALTER COLUMN "seq" DROP NOT NULL,
    ADD COLUMN "parent_id" UUID,
    ADD COLUMN "thread_seq" INTEGER,
    ADD COLUMN "reply_count" INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN "last_reply_at" TIMESTAMPTZ(3);

-- The full UNIQUE (channel_id, seq) becomes partial: replies have no `seq` (raw SQL, Prisma cannot
-- express it; the schema names it in a comment). Same name, so it stays the feed's read index.
DROP INDEX "messages_channel_id_seq_key";
CREATE UNIQUE INDEX "messages_channel_id_seq_key" ON "messages"("channel_id", "seq") WHERE "seq" IS NOT NULL;

-- CreateIndex
CREATE UNIQUE INDEX "messages_parent_id_thread_seq_key" ON "messages"("parent_id", "thread_seq");

-- AddForeignKey
ALTER TABLE "messages" ADD CONSTRAINT "messages_parent_id_fkey" FOREIGN KEY ("parent_id") REFERENCES "messages"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- A channel message has a `seq` and no thread fields; a reply has `parent_id` and `thread_seq`, no
-- `seq`, and no replies of its own (one level of threads).
ALTER TABLE "messages" ADD CONSTRAINT "messages_thread_shape" CHECK (
    ("parent_id" IS NULL AND "thread_seq" IS NULL AND "seq" IS NOT NULL)
    OR ("parent_id" IS NOT NULL AND "thread_seq" IS NOT NULL AND "seq" IS NULL
        AND "reply_count" = 0 AND "last_reply_at" IS NULL)
);
