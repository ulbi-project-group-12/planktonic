-- Scheduled messages (UL-201): the worker sends each one at send_at through the regular send path.
-- CreateEnum
CREATE TYPE "scheduled_message_status" AS ENUM ('PENDING', 'SENDING', 'SENT', 'FAILED');

-- CreateTable
CREATE TABLE "scheduled_messages" (
    "id" UUID NOT NULL DEFAULT uuidv7(),
    "channel_id" UUID NOT NULL,
    "author_id" UUID NOT NULL,
    "client_msg_id" UUID NOT NULL,
    "body" TEXT NOT NULL,
    "send_at" TIMESTAMPTZ(3) NOT NULL,
    "status" "scheduled_message_status" NOT NULL DEFAULT 'PENDING',
    "failure_code" TEXT,
    "message_id" UUID,
    "version" INTEGER NOT NULL DEFAULT 1,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "scheduled_messages_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "scheduled_messages_author_id_status_send_at_idx" ON "scheduled_messages"("author_id", "status", "send_at");

-- CreateIndex
CREATE INDEX "scheduled_messages_status_send_at_idx" ON "scheduled_messages"("status", "send_at");

-- CreateIndex
CREATE UNIQUE INDEX "scheduled_messages_author_id_client_msg_id_key" ON "scheduled_messages"("author_id", "client_msg_id");

-- AddForeignKey
ALTER TABLE "scheduled_messages" ADD CONSTRAINT "scheduled_messages_channel_id_fkey" FOREIGN KEY ("channel_id") REFERENCES "channels"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "scheduled_messages" ADD CONSTRAINT "scheduled_messages_author_id_fkey" FOREIGN KEY ("author_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

