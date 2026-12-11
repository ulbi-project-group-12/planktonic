-- UL-200: forwarding. A forwarded copy is an ordinary message of its channel (its body is the note)
-- plus an immutable snapshot of the original. Messages are soft-deleted, but a channel, project or
-- workspace removed with its messages takes the link with it (SET NULL): the copy then shows no card
-- instead of blocking the delete.

-- AlterTable
ALTER TABLE "messages" ADD COLUMN     "forwarded_body" TEXT,
ADD COLUMN     "forwarded_channel_id" UUID,
ADD COLUMN     "forwarded_created_at" TIMESTAMPTZ(3),
ADD COLUMN     "forwarded_from_id" UUID;

-- CreateIndex
CREATE INDEX "messages_forwarded_from_id_idx" ON "messages"("forwarded_from_id");

-- AddForeignKey
ALTER TABLE "messages" ADD CONSTRAINT "messages_forwarded_from_id_fkey" FOREIGN KEY ("forwarded_from_id") REFERENCES "messages"("id") ON DELETE SET NULL ON UPDATE CASCADE;
