-- Which near deadlines were already announced, and to whom (UL-309): the primary key lets the hourly
-- `tasks.deadline` scan announce each one once. A new table only, nothing existing changes.
-- CreateTable
CREATE TABLE "task_due_reminders" (
    "task_id" UUID NOT NULL,
    "assignee_id" UUID NOT NULL,
    "due_date" DATE NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "task_due_reminders_pkey" PRIMARY KEY ("task_id","assignee_id","due_date")
);

-- AddForeignKey
ALTER TABLE "task_due_reminders" ADD CONSTRAINT "task_due_reminders_task_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "task_due_reminders" ADD CONSTRAINT "task_due_reminders_assignee_id_fkey" FOREIGN KEY ("assignee_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
