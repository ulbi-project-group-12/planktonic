-- UL-330: one message per pull request in the notification channel of its repository.

-- AlterEnum
-- Nothing here may use the new value: Postgres allows that only after this transaction.
ALTER TYPE "message_kind" ADD VALUE 'GITHUB';

-- AlterTable
ALTER TABLE "pull_requests" ADD COLUMN "message_id" UUID;

-- CreateIndex
CREATE UNIQUE INDEX "pull_requests_message_id_key" ON "pull_requests"("message_id");

-- AddForeignKey
ALTER TABLE "pull_requests" ADD CONSTRAINT "pull_requests_message_id_fkey" FOREIGN KEY ("message_id") REFERENCES "messages"("id") ON DELETE SET NULL ON UPDATE CASCADE;
