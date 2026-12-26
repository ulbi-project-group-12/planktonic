-- The links between pull requests and tasks (UL-325); new and empty. They go with the task and with
-- the pull request. The previous version does not know the table.

-- CreateEnum
CREATE TYPE "pr_link_source" AS ENUM ('BODY_CLOSES', 'TITLE', 'BRANCH', 'BODY', 'MANUAL');

-- CreateTable
CREATE TABLE "task_pull_requests" (
    "task_id" UUID NOT NULL,
    "pull_request_id" UUID NOT NULL,
    "source" "pr_link_source" NOT NULL,
    "drives" BOOLEAN NOT NULL,
    "manual" BOOLEAN NOT NULL DEFAULT false,
    "linked_by_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "task_pull_requests_pkey" PRIMARY KEY ("task_id","pull_request_id")
);

-- CreateIndex
CREATE INDEX "task_pull_requests_pull_request_id_idx" ON "task_pull_requests"("pull_request_id");

-- AddForeignKey
ALTER TABLE "task_pull_requests" ADD CONSTRAINT "task_pull_requests_task_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "task_pull_requests" ADD CONSTRAINT "task_pull_requests_pull_request_id_fkey" FOREIGN KEY ("pull_request_id") REFERENCES "pull_requests"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "task_pull_requests" ADD CONSTRAINT "task_pull_requests_linked_by_id_fkey" FOREIGN KEY ("linked_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

