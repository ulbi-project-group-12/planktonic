-- UL-330: one message per pull request in the notification channel of its repository.

-- AlterEnum
-- Nothing here may use the new value: Postgres allows that only after this transaction.
ALTER TYPE "message_kind" ADD VALUE 'GITHUB';

-- CreateTable
CREATE TABLE "pull_request_messages" (
    "message_id" UUID NOT NULL,
    "pull_request_id" UUID NOT NULL,

    CONSTRAINT "pull_request_messages_pkey" PRIMARY KEY ("message_id")
);

-- CreateIndex
CREATE INDEX "pull_request_messages_pull_request_id_idx" ON "pull_request_messages"("pull_request_id");

-- AddForeignKey
ALTER TABLE "pull_request_messages" ADD CONSTRAINT "pull_request_messages_message_id_fkey" FOREIGN KEY ("message_id") REFERENCES "messages"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pull_request_messages" ADD CONSTRAINT "pull_request_messages_pull_request_id_fkey" FOREIGN KEY ("pull_request_id") REFERENCES "pull_requests"("id") ON DELETE CASCADE ON UPDATE CASCADE;
