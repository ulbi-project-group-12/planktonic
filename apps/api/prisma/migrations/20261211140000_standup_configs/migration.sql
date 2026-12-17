-- CreateTable
CREATE TABLE "standup_configs" (
    "id" UUID NOT NULL DEFAULT uuidv7(),
    "project_id" UUID NOT NULL,
    "channel_id" UUID NOT NULL,
    "questions" JSONB NOT NULL,
    "local_time" TEXT NOT NULL,
    "days" INTEGER[],
    "tz" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "standup_configs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "standup_configs_project_id_key" ON "standup_configs"("project_id");

-- CreateIndex
CREATE INDEX "standup_configs_channel_id_idx" ON "standup_configs"("channel_id");

-- AddForeignKey
ALTER TABLE "standup_configs" ADD CONSTRAINT "standup_configs_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "standup_configs" ADD CONSTRAINT "standup_configs_channel_id_fkey" FOREIGN KEY ("channel_id") REFERENCES "channels"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- The api validates every field (UL-370); these keep a script or a later job from writing a
-- schedule the scheduler cannot run. Not expressible in Prisma.
ALTER TABLE "standup_configs" ADD CONSTRAINT "standup_configs_local_time_check"
    CHECK ("local_time" ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$');
ALTER TABLE "standup_configs" ADD CONSTRAINT "standup_configs_days_check"
    CHECK ("days" IS NOT NULL AND cardinality("days") BETWEEN 1 AND 7 AND "days" <@ ARRAY[1, 2, 3, 4, 5, 6, 7]);
ALTER TABLE "standup_configs" ADD CONSTRAINT "standup_configs_questions_check"
    CHECK (jsonb_typeof("questions") = 'array' AND jsonb_array_length("questions") >= 1);
