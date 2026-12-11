-- CreateEnum
CREATE TYPE "message_kind" AS ENUM ('USER', 'STANDUP');

-- AlterTable
ALTER TABLE "messages" ADD COLUMN "kind" "message_kind" NOT NULL DEFAULT 'USER';

-- AlterTable
ALTER TABLE "standup_configs" ADD COLUMN "updated_by_id" UUID;

-- CreateTable
CREATE TABLE "standup_runs" (
    "id" UUID NOT NULL DEFAULT uuidv7(),
    "config_id" UUID NOT NULL,
    "local_date" TEXT NOT NULL,
    "questions" JSONB NOT NULL,
    "thread_root_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "standup_runs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "standup_runs_thread_root_id_key" ON "standup_runs"("thread_root_id");

-- CreateIndex
CREATE UNIQUE INDEX "standup_runs_config_id_local_date_key" ON "standup_runs"("config_id", "local_date");

-- AddForeignKey
ALTER TABLE "standup_configs" ADD CONSTRAINT "standup_configs_updated_by_id_fkey" FOREIGN KEY ("updated_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "standup_runs" ADD CONSTRAINT "standup_runs_config_id_fkey" FOREIGN KEY ("config_id") REFERENCES "standup_configs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "standup_runs" ADD CONSTRAINT "standup_runs_thread_root_id_fkey" FOREIGN KEY ("thread_root_id") REFERENCES "messages"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- A calendar date, so a string sort is a date sort (UL-375 lists runs by day).
ALTER TABLE "standup_runs" ADD CONSTRAINT "standup_runs_local_date_check"
    CHECK ("local_date" ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$');
