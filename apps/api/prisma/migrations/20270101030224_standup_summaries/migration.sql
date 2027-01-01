-- The AI summary of a standup day (UL-407): see prisma/schema/standup.prisma. The table is new and
-- empty. Everything but the CHECK at the end is what `prisma migrate diff` made from the schema.

-- CreateEnum
CREATE TYPE "standup_summary_status" AS ENUM ('PENDING', 'READY', 'ERROR');

-- CreateTable
CREATE TABLE "standup_summaries" (
    "run_id" UUID NOT NULL,
    "status" "standup_summary_status" NOT NULL,
    "run_token" UUID NOT NULL,
    "requested_by_id" UUID,
    "requested_at" TIMESTAMPTZ(3) NOT NULL,
    "started_at" TIMESTAMPTZ(3),
    "sections" JSONB,
    "sources" JSONB NOT NULL DEFAULT '[]',
    "source_message_ids" UUID[] DEFAULT ARRAY[]::UUID[],
    "generated_at" TIMESTAMPTZ(3),
    "error_code" TEXT,
    "model" TEXT,
    "tokens_in" INTEGER NOT NULL DEFAULT 0,
    "tokens_out" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "standup_summaries_pkey" PRIMARY KEY ("run_id")
);

-- CreateIndex
CREATE INDEX "standup_summaries_requested_by_id_idx" ON "standup_summaries"("requested_by_id");

-- CreateIndex
CREATE INDEX "standup_summaries_source_message_ids_idx" ON "standup_summaries" USING GIN ("source_message_ids");

-- AddForeignKey
ALTER TABLE "standup_summaries" ADD CONSTRAINT "standup_summaries_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "standup_runs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "standup_summaries" ADD CONSTRAINT "standup_summaries_requested_by_id_fkey" FOREIGN KEY ("requested_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Raw SQL only: Prisma leaves a list column nullable.
ALTER TABLE "standup_summaries" ADD CONSTRAINT "standup_summaries_source_message_ids_check" CHECK ("source_message_ids" IS NOT NULL);
