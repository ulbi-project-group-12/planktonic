-- UL-1037: saving a decision again after a lost answer gives back the stored one. Expand only: the
-- column stays NULL for a client that sends no key and for the previous api version, and NULLs never
-- conflict. A short log of a few rows per project: the plain index build holds its writes for a moment.
-- AlterTable
ALTER TABLE "decisions" ADD COLUMN "client_request_id" UUID;

-- CreateIndex
CREATE UNIQUE INDEX "decisions_author_id_client_request_id_key" ON "decisions"("author_id", "client_request_id");
