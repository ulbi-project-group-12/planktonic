-- UL-248: pinned messages, shared by everyone who can read the channel. The key makes a second pin
-- of the same message a no-op. A soft-deleted message loses its pins in the delete transaction;
-- the cascades only cover hard deletes, which the api does not do.
-- CreateTable
CREATE TABLE "pins" (
    "channel_id" UUID NOT NULL,
    "message_id" UUID NOT NULL,
    "pinned_by" UUID NOT NULL,
    "pinned_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "pins_pkey" PRIMARY KEY ("channel_id","message_id")
);

-- CreateIndex
CREATE INDEX "pins_message_id_idx" ON "pins"("message_id");

-- CreateIndex
CREATE INDEX "pins_pinned_by_idx" ON "pins"("pinned_by");

-- AddForeignKey
ALTER TABLE "pins" ADD CONSTRAINT "pins_channel_id_fkey" FOREIGN KEY ("channel_id") REFERENCES "channels"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pins" ADD CONSTRAINT "pins_message_id_fkey" FOREIGN KEY ("message_id") REFERENCES "messages"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pins" ADD CONSTRAINT "pins_pinned_by_fkey" FOREIGN KEY ("pinned_by") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
