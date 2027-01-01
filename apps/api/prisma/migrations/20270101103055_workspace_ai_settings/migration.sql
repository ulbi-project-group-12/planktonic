-- The own AI provider of a workspace (UL-537): see prisma/schema/workspace.prisma. The table is new and
-- empty; code without it goes on working. All of it is what `prisma migrate diff` made from the schema.

-- CreateTable
CREATE TABLE "workspace_ai_settings" (
    "workspace_id" UUID NOT NULL,
    "base_url" TEXT NOT NULL,
    "chat_model" TEXT NOT NULL,
    "api_key_ciphertext" TEXT NOT NULL,
    "api_key_last4" TEXT,
    "enabled" BOOLEAN NOT NULL,
    "daily_token_budget" INTEGER,
    "rpm_limit" INTEGER,
    "last_checked_at" TIMESTAMPTZ(3),
    "last_check_error" TEXT,
    "version" UUID NOT NULL,
    "updated_by_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "workspace_ai_settings_pkey" PRIMARY KEY ("workspace_id")
);

-- CreateIndex
CREATE INDEX "workspace_ai_settings_updated_by_id_idx" ON "workspace_ai_settings"("updated_by_id");

-- AddForeignKey
ALTER TABLE "workspace_ai_settings" ADD CONSTRAINT "workspace_ai_settings_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "workspace_ai_settings" ADD CONSTRAINT "workspace_ai_settings_updated_by_id_fkey" FOREIGN KEY ("updated_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

