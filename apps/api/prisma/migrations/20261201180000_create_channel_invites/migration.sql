-- CreateTable
CREATE TABLE "channel_invites" (
    "id" UUID NOT NULL DEFAULT uuidv7(),
    "channel_id" UUID NOT NULL,
    "recipient_id" UUID NOT NULL,
    "created_by_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "channel_invites_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "channel_invites_recipient_id_idx" ON "channel_invites"("recipient_id");

-- CreateIndex
CREATE INDEX "channel_invites_created_by_id_idx" ON "channel_invites"("created_by_id");

-- CreateIndex
CREATE UNIQUE INDEX "channel_invites_channel_id_recipient_id_key" ON "channel_invites"("channel_id", "recipient_id");

-- AddForeignKey
ALTER TABLE "channel_invites" ADD CONSTRAINT "channel_invites_channel_id_fkey" FOREIGN KEY ("channel_id") REFERENCES "channels"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "channel_invites" ADD CONSTRAINT "channel_invites_recipient_id_fkey" FOREIGN KEY ("recipient_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "channel_invites" ADD CONSTRAINT "channel_invites_created_by_id_fkey" FOREIGN KEY ("created_by_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AlterTable: join time of a channel member. ADR-0002 §6 hands the ADMIN role of a PRIVATE channel
-- that loses its last admin to the member who joined first. Rows written before this column existed
-- get the migration time; ties are broken by user_id.
ALTER TABLE "channel_members" ADD COLUMN "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;
