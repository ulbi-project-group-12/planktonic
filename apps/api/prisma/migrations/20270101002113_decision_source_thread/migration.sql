-- UL-378: a decision saved from a whole thread. Expand only: the column stays NULL for every decision
-- there is and for the previous api version, which neither reads nor writes it. A short log of a few
-- rows per project: the plain index build and the check hold its writes for a moment. The foreign key
-- holds the writes of "messages" as long, too: with the column all NULL there is nothing to look up.
-- AlterTable
ALTER TABLE "decisions" ADD COLUMN "source_thread_root_id" UUID;

-- CreateIndex
CREATE INDEX "decisions_source_thread_root_id_idx" ON "decisions"("source_thread_root_id");

-- AddForeignKey
ALTER TABLE "decisions" ADD CONSTRAINT "decisions_source_thread_root_id_fkey" FOREIGN KEY ("source_thread_root_id") REFERENCES "messages"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Raw SQL below: Prisma does not express CHECK constraints.
-- One source at most: a message or a thread. None for a replacement (UL-379).
ALTER TABLE "decisions" ADD CONSTRAINT "decisions_one_source_check"
    CHECK (num_nonnulls("source_message_id", "source_thread_root_id") <= 1);
