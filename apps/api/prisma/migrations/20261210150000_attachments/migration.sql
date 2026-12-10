-- Message attachments (UL-263, ADR-0003): a file belongs to exactly one message or task.

-- AlterTable
-- The same columns as UL-266's 20261210140000_file_dimensions (#269), which the worker fills with
-- the previews. IF NOT EXISTS so that either branch can land first: whichever runs second is a
-- no-op here, and both leave one nullable INTEGER each.
ALTER TABLE "files" ADD COLUMN IF NOT EXISTS "width" INTEGER,
ADD COLUMN IF NOT EXISTS "height" INTEGER;

-- CreateTable
CREATE TABLE "attachments" (
    "file_id" UUID NOT NULL,
    "message_id" UUID,
    "task_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "attachments_pkey" PRIMARY KEY ("file_id")
);

-- CreateIndex
CREATE INDEX "attachments_message_id_idx" ON "attachments"("message_id");

-- CreateIndex
CREATE INDEX "attachments_task_id_idx" ON "attachments"("task_id");

-- AddForeignKey
ALTER TABLE "attachments" ADD CONSTRAINT "attachments_file_id_fkey" FOREIGN KEY ("file_id") REFERENCES "files"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "attachments" ADD CONSTRAINT "attachments_message_id_fkey" FOREIGN KEY ("message_id") REFERENCES "messages"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "attachments" ADD CONSTRAINT "attachments_task_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Exactly one owner (ADR-0003, raw SQL: Prisma cannot express it).
ALTER TABLE "attachments" ADD CONSTRAINT "attachments_one_owner"
    CHECK (num_nonnulls("message_id", "task_id") = 1);
