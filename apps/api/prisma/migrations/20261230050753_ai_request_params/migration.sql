-- UL-405: where a catch-up starts from. Expand only: the column stays NULL for the other kinds and for
-- the previous api version, whose worker does not read it. A nullable column without a default rewrites
-- nothing: the table is locked for a moment, for the catalog alone.
-- AlterTable
ALTER TABLE "ai_requests" ADD COLUMN     "params" JSONB;
