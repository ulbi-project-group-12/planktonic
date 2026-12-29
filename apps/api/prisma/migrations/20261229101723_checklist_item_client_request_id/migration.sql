-- UL-592: adding a checklist item again after a lost answer gives back the first item. Expand only:
-- both columns stay NULL for a client that sends no key and for the previous api version, and NULLs
-- never conflict. Nullable columns without a default rewrite nothing. The table is locked until the
-- index is built, which reads it once: well under a second for 100 000 items.
-- AlterTable
ALTER TABLE "checklist_items" ADD COLUMN     "client_request_hash" TEXT,
ADD COLUMN     "client_request_id" UUID;

-- CreateIndex
CREATE UNIQUE INDEX "checklist_items_task_id_client_request_id_key" ON "checklist_items"("task_id", "client_request_id");
