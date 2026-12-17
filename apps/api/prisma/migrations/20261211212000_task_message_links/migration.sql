-- UL-287: messages linked to a task by hand (ADR-0003, `TaskMessageLink`). A plain many-to-many
-- relation: only the ids are stored, the author and the text are read at request time behind the
-- reader's channel access. Unlinking deletes the row; both parents cascade (a link is a child
-- relation, ADR-0003 "foreign keys"), while the user who linked is RESTRICT like every author.
-- CreateTable
CREATE TABLE "task_message_links" (
    "task_id" UUID NOT NULL,
    "message_id" UUID NOT NULL,
    "linked_by_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "task_message_links_pkey" PRIMARY KEY ("task_id","message_id")
);

-- CreateIndex
CREATE INDEX "task_message_links_message_id_idx" ON "task_message_links"("message_id");

-- AddForeignKey
ALTER TABLE "task_message_links" ADD CONSTRAINT "task_message_links_task_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "task_message_links" ADD CONSTRAINT "task_message_links_message_id_fkey" FOREIGN KEY ("message_id") REFERENCES "messages"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "task_message_links" ADD CONSTRAINT "task_message_links_linked_by_id_fkey" FOREIGN KEY ("linked_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
