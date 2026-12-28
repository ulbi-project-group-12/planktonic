-- UL-1022: creating a task again after a lost answer gives back the first task. Expand only: both
-- columns stay NULL for a client that sends no key and for the previous api version, and NULLs never
-- conflict. Nullable columns without a default rewrite nothing. The plain index build reads the table
-- once and holds its writes meanwhile, reads go on: well under a second for 100 000 tasks.
-- AlterTable
ALTER TABLE "tasks" ADD COLUMN     "client_request_hash" TEXT,
ADD COLUMN     "client_request_id" UUID;

-- CreateIndex
CREATE UNIQUE INDEX "tasks_author_id_client_request_id_key" ON "tasks"("author_id", "client_request_id");
