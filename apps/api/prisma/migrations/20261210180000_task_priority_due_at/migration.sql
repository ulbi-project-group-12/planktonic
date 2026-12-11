-- UL-279: task priority and deadline. Existing rows get MEDIUM and no deadline.
CREATE TYPE "task_priority" AS ENUM ('LOW', 'MEDIUM', 'HIGH', 'URGENT');

ALTER TABLE "tasks"
  ADD COLUMN "priority" "task_priority" NOT NULL DEFAULT 'MEDIUM',
  ADD COLUMN "due_at" TIMESTAMPTZ(3);
