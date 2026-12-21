-- A decision that replaces an earlier one (UL-379). Expand only: both columns stay NULL for every
-- decision that replaces nothing, so the old rows and the previous api version remain valid.
-- AlterTable
ALTER TABLE "decisions" ADD COLUMN "supersedes_id" UUID,
ADD COLUMN "supersede_reason" TEXT;

-- CreateIndex
-- One decision has at most one replacement, whatever the application does.
CREATE UNIQUE INDEX "decisions_supersedes_id_key" ON "decisions"("supersedes_id");

-- AddForeignKey
ALTER TABLE "decisions" ADD CONSTRAINT "decisions_supersedes_id_fkey" FOREIGN KEY ("supersedes_id") REFERENCES "decisions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Raw SQL below: Prisma does not express CHECK constraints.
-- A replacement always says why, and only a replacement does.
ALTER TABLE "decisions" ADD CONSTRAINT "decisions_supersede_pair_check"
    CHECK (("supersedes_id" IS NULL) = ("supersede_reason" IS NULL));

ALTER TABLE "decisions" ADD CONSTRAINT "decisions_supersede_not_self_check"
    CHECK ("supersedes_id" <> "id");
