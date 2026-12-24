-- The AI search index (UL-387): see prisma/schema/ai-chunk.prisma. The table is new and empty.
-- Everything but the two CHECKs at the end is what `prisma migrate diff` made from the schema.

-- CreateEnum
CREATE TYPE "ai_chunk_source" AS ENUM ('CHANNEL_WINDOW', 'THREAD', 'TASK', 'DECISION', 'STANDUP_ANSWER', 'PULL_REQUEST');

-- CreateTable
CREATE TABLE "ai_chunks" (
    "id" UUID NOT NULL DEFAULT uuidv7(),
    "source_type" "ai_chunk_source" NOT NULL,
    "source_id" UUID NOT NULL,
    "window_seq" BIGINT NOT NULL DEFAULT 0,
    "part" INTEGER NOT NULL DEFAULT 0,
    "workspace_id" UUID NOT NULL,
    "project_id" UUID,
    "channel_id" UUID,
    "message_ids" UUID[] DEFAULT ARRAY[]::UUID[],
    "content" TEXT NOT NULL,
    "content_hash" TEXT NOT NULL,
    "model" TEXT NOT NULL,
    "source_updated_at" TIMESTAMPTZ(3) NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "embedding" vector(1024) NOT NULL,

    CONSTRAINT "ai_chunks_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ai_chunks_workspace_id_idx" ON "ai_chunks"("workspace_id");

-- CreateIndex
CREATE INDEX "ai_chunks_project_id_idx" ON "ai_chunks"("project_id");

-- CreateIndex
CREATE INDEX "ai_chunks_channel_id_idx" ON "ai_chunks"("channel_id");

-- CreateIndex
CREATE INDEX "ai_chunks_message_ids_idx" ON "ai_chunks" USING GIN ("message_ids");

-- CreateIndex
CREATE UNIQUE INDEX "ai_chunks_source_type_source_id_window_seq_part_key" ON "ai_chunks"("source_type", "source_id", "window_seq", "part");

-- AddForeignKey
ALTER TABLE "ai_chunks" ADD CONSTRAINT "ai_chunks_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ai_chunks" ADD CONSTRAINT "ai_chunks_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ai_chunks" ADD CONSTRAINT "ai_chunks_channel_id_fkey" FOREIGN KEY ("channel_id") REFERENCES "channels"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Raw SQL only: a search filters chunks by the reader's channels and projects, so one of them is
-- always there.
ALTER TABLE "ai_chunks" ADD CONSTRAINT "ai_chunks_scope_check" CHECK ("channel_id" IS NOT NULL OR "project_id" IS NOT NULL);

-- Raw SQL only: Prisma leaves a list column nullable.
ALTER TABLE "ai_chunks" ADD CONSTRAINT "ai_chunks_message_ids_check" CHECK ("message_ids" IS NOT NULL);
