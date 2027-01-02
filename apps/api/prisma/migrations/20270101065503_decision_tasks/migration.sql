-- Tasks linked to a decision (UL-380): see prisma/schema/decision.prisma. A new, empty table only;
-- made by `prisma migrate diff` from the schema.

-- CreateTable
CREATE TABLE "decision_tasks" (
    "decision_id" UUID NOT NULL,
    "task_id" UUID NOT NULL,
    "created_by_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "decision_tasks_pkey" PRIMARY KEY ("decision_id","task_id")
);

-- CreateIndex
CREATE INDEX "decision_tasks_task_id_idx" ON "decision_tasks"("task_id");

-- AddForeignKey
ALTER TABLE "decision_tasks" ADD CONSTRAINT "decision_tasks_decision_id_fkey" FOREIGN KEY ("decision_id") REFERENCES "decisions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "decision_tasks" ADD CONSTRAINT "decision_tasks_task_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "decision_tasks" ADD CONSTRAINT "decision_tasks_created_by_id_fkey" FOREIGN KEY ("created_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
