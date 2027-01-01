-- UL-378: a decision saved from a whole thread. Expand only: the column stays NULL for every decision
-- there is and for the previous api version, which neither reads nor writes it.
-- It runs beside the serving api, and Prisma sends a file as one implicit transaction, so every lock
-- taken here is held to its end. Nothing here reads the rows: both constraints are NOT VALID, which
-- still checks each new row. The next migration, a transaction of its own, checks the old ones.
-- AlterTable
ALTER TABLE "decisions" ADD COLUMN "source_thread_root_id" UUID;

-- AddForeignKey
ALTER TABLE "decisions" ADD CONSTRAINT "decisions_source_thread_root_id_fkey" FOREIGN KEY ("source_thread_root_id") REFERENCES "messages"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;

-- Raw SQL below: Prisma does not express CHECK constraints.
-- One source at most: a message or a thread. None for a replacement (UL-379).
ALTER TABLE "decisions" ADD CONSTRAINT "decisions_one_source_check"
    CHECK (num_nonnulls("source_message_id", "source_thread_root_id") <= 1) NOT VALID;
