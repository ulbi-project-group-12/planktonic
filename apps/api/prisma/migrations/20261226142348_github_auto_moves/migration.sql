-- UL-326: automatic moves of a task by its pull request. Both columns are nullable, and the previous
-- version neither reads nor writes them.

-- AlterTable
ALTER TABLE "pull_requests" ADD COLUMN     "moves_at" TIMESTAMPTZ(3);

-- AlterTable
ALTER TABLE "task_events" ADD COLUMN     "pull_request_id" UUID;

-- CreateIndex
CREATE INDEX "task_events_pull_request_id_idx" ON "task_events"("pull_request_id");

-- AddForeignKey
ALTER TABLE "task_events" ADD CONSTRAINT "task_events_pull_request_id_fkey" FOREIGN KEY ("pull_request_id") REFERENCES "pull_requests"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Raw SQL (Prisma does not express a partial index here): one delivery moves a task once. The
-- delivery goes first, so the index also serves reading the moves of a delivery. No row has a
-- `delivery_id` yet.
CREATE UNIQUE INDEX "task_events_task_delivery_key" ON "task_events"("delivery_id", "task_id")
    WHERE "delivery_id" IS NOT NULL;
