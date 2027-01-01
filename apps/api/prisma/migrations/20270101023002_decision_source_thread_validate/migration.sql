-- UL-378, the second half of decision_source_thread, apart from it so that its stronger locks are gone
-- by now. Reading the rows here leaves reads and writes of "decisions" and "messages" running.
ALTER TABLE "decisions" VALIDATE CONSTRAINT "decisions_source_thread_root_id_fkey";
ALTER TABLE "decisions" VALIDATE CONSTRAINT "decisions_one_source_check";

-- Last: a plain build holds the writes of "decisions" until it ends, a moment for a few rows per
-- project. Reads go on.
-- CreateIndex
CREATE INDEX "decisions_source_thread_root_id_idx" ON "decisions"("source_thread_root_id");
