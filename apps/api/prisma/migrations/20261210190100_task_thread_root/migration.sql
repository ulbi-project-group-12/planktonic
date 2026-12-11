-- Task discussion thread (UL-288). A task created from a message discusses in that message's
-- thread: the message itself, or its root when the message was a thread reply (threads are one
-- level deep, UL-242). Messages are soft-deleted, so the link survives a deletion.

-- AlterTable
ALTER TABLE "tasks" ADD COLUMN "thread_root_id" UUID;

-- Backfill the tasks created from a message before this column existed.
UPDATE "tasks" AS t
SET "thread_root_id" = COALESCE(m."parent_id", m."id")
FROM "messages" AS m
WHERE t."source_message_id" = m."id" AND t."thread_root_id" IS NULL;

-- CreateIndex
CREATE INDEX "tasks_thread_root_id_idx" ON "tasks"("thread_root_id");

-- AddForeignKey
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_thread_root_id_fkey" FOREIGN KEY ("thread_root_id") REFERENCES "messages"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
