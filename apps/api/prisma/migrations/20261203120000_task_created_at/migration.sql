-- UL-276: the task card shows the creation date. uuidv7 ids carry a timestamp, but the contract
-- reads a column, the same way messages do — sorting and indexing never parse ids.
-- AlterTable
ALTER TABLE "tasks" ADD COLUMN "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

-- Rows written before this migration get the exact creation moment back from the id's embedded
-- timestamp: uuid_extract_timestamp reads it as UTC, AT TIME ZONE turns it into a timestamptz.
UPDATE "tasks" SET "created_at" = uuid_extract_timestamp("id") AT TIME ZONE 'UTC';
