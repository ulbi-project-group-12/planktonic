-- The model catalog of the shared AI provider (UL-547): written by the worker job
-- `ai.catalog_sync`, see ai-model.prisma. A new table only, nothing existing changes.
-- CreateTable
CREATE TABLE "ai_models" (
    "id" UUID NOT NULL DEFAULT uuidv7(),
    "provider" TEXT NOT NULL,
    "model_id" TEXT NOT NULL,
    "display_name" TEXT NOT NULL,
    "context_length" INTEGER NOT NULL,
    "max_completion_tokens" INTEGER,
    "is_free" BOOLEAN NOT NULL,
    "supported_parameters" JSONB NOT NULL,
    "supports_structured_outputs" BOOLEAN NOT NULL,
    "expiration_date" TIMESTAMPTZ(3),
    "catalog_synced_at" TIMESTAMPTZ(3) NOT NULL,
    "missing_from_catalog_since" TIMESTAMPTZ(3),
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "priority" INTEGER NOT NULL DEFAULT 0,
    "disabled_reason" TEXT,
    "updated_by_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ai_models_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ai_models_enabled_priority_idx" ON "ai_models"("enabled", "priority");

-- CreateIndex
CREATE UNIQUE INDEX "ai_models_provider_model_id_key" ON "ai_models"("provider", "model_id");
