-- The AI request pipeline (UL-384). UNIQUE (user_id, client_request_id) makes POST /ai/requests
-- idempotent; status moves only through guarded updates (see ai-request.prisma).
-- CreateEnum
CREATE TYPE "ai_kind" AS ENUM ('CATCHUP', 'QA', 'TASKS', 'PROJECT_SUMMARY', 'WEEKLY', 'STANDUP', 'DECISION');

-- CreateEnum
CREATE TYPE "ai_request_status" AS ENUM ('QUEUED', 'RUNNING', 'DONE', 'ERROR', 'CANCELLED');

-- CreateTable
CREATE TABLE "ai_requests" (
    "id" UUID NOT NULL DEFAULT uuidv7(),
    "user_id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "kind" "ai_kind" NOT NULL,
    "scope" JSONB NOT NULL,
    "project_id" UUID,
    "channel_id" UUID,
    "root_message_id" UUID,
    "question" TEXT,
    "client_request_id" UUID NOT NULL,
    "priority" INTEGER NOT NULL,
    "status" "ai_request_status" NOT NULL DEFAULT 'QUEUED',
    "result" JSONB,
    "error_code" TEXT,
    "model" TEXT,
    "tokens_in" INTEGER NOT NULL DEFAULT 0,
    "tokens_out" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "started_at" TIMESTAMPTZ(3),
    "finished_at" TIMESTAMPTZ(3),

    CONSTRAINT "ai_requests_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ai_requests_workspace_id_idx" ON "ai_requests"("workspace_id");

-- CreateIndex
CREATE UNIQUE INDEX "ai_requests_user_id_client_request_id_key" ON "ai_requests"("user_id", "client_request_id");

-- AddForeignKey
ALTER TABLE "ai_requests" ADD CONSTRAINT "ai_requests_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ai_requests" ADD CONSTRAINT "ai_requests_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;
