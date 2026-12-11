-- UL-278: the task assignee. Users are deactivated, never hard-deleted, so RESTRICT cannot fire
-- in practice; an assignment outlives the person leaving the project, and the history keeps the
-- name shown at the time of each change.
-- AlterTable
ALTER TABLE "tasks" ADD COLUMN "assignee_id" UUID;

-- AddForeignKey
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_assignee_id_fkey" FOREIGN KEY ("assignee_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- CreateIndex
CREATE INDEX "tasks_assignee_id_idx" ON "tasks"("assignee_id");
