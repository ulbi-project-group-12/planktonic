-- Task file uploads (UL-286): a file is uploaded into exactly one channel or for exactly one
-- task. `channel_id` becomes nullable, `task_id` is new; the CHECK keeps exactly one of them.

-- AlterTable
ALTER TABLE "files" ALTER COLUMN "channel_id" DROP NOT NULL,
ADD COLUMN "task_id" UUID;

-- CreateIndex
CREATE INDEX "files_task_id_idx" ON "files"("task_id");

-- AddForeignKey
ALTER TABLE "files" ADD CONSTRAINT "files_task_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Exactly one upload owner (UL-286, raw SQL: Prisma cannot express it). Rows written before this
-- migration all have a channel and no task, so the constraint holds for them.
ALTER TABLE "files" ADD CONSTRAINT "files_one_upload_owner"
    CHECK (num_nonnulls("channel_id", "task_id") = 1);
