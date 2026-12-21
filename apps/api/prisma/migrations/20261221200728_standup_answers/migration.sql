-- CreateTable
CREATE TABLE "standup_answers" (
    "id" UUID NOT NULL DEFAULT uuidv7(),
    "run_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "message_id" UUID NOT NULL,
    "answers" JSONB NOT NULL,
    "message_version" INTEGER NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "standup_answers_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "standup_answers_message_id_key" ON "standup_answers"("message_id");

-- CreateIndex
CREATE INDEX "standup_answers_user_id_idx" ON "standup_answers"("user_id");

-- CreateIndex
CREATE UNIQUE INDEX "standup_answers_run_id_user_id_key" ON "standup_answers"("run_id", "user_id");

-- AddForeignKey
ALTER TABLE "standup_answers" ADD CONSTRAINT "standup_answers_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "standup_runs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "standup_answers" ADD CONSTRAINT "standup_answers_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "standup_answers" ADD CONSTRAINT "standup_answers_message_id_fkey" FOREIGN KEY ("message_id") REFERENCES "messages"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
