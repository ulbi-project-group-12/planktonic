-- UL-283: a task created from a message keeps the link. Messages are soft-deleted, never hard-
-- deleted, so RESTRICT cannot fire in practice; the link outlives the message text, and the card
-- falls back to a tombstone once the message is deleted.
-- AlterTable
ALTER TABLE "tasks" ADD COLUMN "source_message_id" UUID;

-- AddForeignKey
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_source_message_id_fkey" FOREIGN KEY ("source_message_id") REFERENCES "messages"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- CreateIndex
CREATE INDEX "tasks_source_message_id_idx" ON "tasks"("source_message_id");
