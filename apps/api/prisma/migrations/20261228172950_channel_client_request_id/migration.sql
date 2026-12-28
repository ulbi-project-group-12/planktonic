-- UL-1038: creating a group conversation again after a lost answer gives back the first group. Expand
-- only: both columns stay NULL for every other channel, for a client that sends no key and for the
-- previous api version, and NULLs never conflict. Nullable columns without a default rewrite nothing,
-- and the table has one short row per channel: the plain index build holds its writes for a moment.
-- AlterTable
ALTER TABLE "channels" ADD COLUMN     "client_request_hash" TEXT,
ADD COLUMN     "client_request_id" UUID;

-- CreateIndex
CREATE UNIQUE INDEX "channels_created_by_id_client_request_id_key" ON "channels"("created_by_id", "client_request_id");
