-- UL-356: what became of a notification outside the app, one row per delivery channel. A new, empty
-- table: the previous version neither reads nor writes it, and nothing is written for notifications
-- that exist already. The foreign key locks only "notifications", for a moment.

-- CreateEnum
CREATE TYPE "notification_delivery_channel" AS ENUM ('TELEGRAM', 'WEB_PUSH');

-- CreateEnum
CREATE TYPE "notification_delivery_state" AS ENUM ('PENDING', 'SENDING', 'SENT', 'SKIPPED', 'FAILED');

-- CreateTable
CREATE TABLE "notification_deliveries" (
    "notification_id" UUID NOT NULL,
    "channel" "notification_delivery_channel" NOT NULL,
    "user_id" UUID NOT NULL,
    "state" "notification_delivery_state" NOT NULL DEFAULT 'PENDING',
    "send_after" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "skip_reason" TEXT,

    CONSTRAINT "notification_deliveries_pkey" PRIMARY KEY ("notification_id","channel")
);

-- The deliveries of one person that still wait.
CREATE INDEX "notification_deliveries_user_id_pending_idx" ON "notification_deliveries"("user_id")
  WHERE (state = 'PENDING'::notification_delivery_state);

-- The unfinished deliveries, oldest first: what the sweep reads every minute.
CREATE INDEX "notification_deliveries_send_after_open_idx" ON "notification_deliveries"("send_after", "notification_id")
  WHERE (state = ANY (ARRAY['PENDING'::notification_delivery_state, 'SENDING'::notification_delivery_state]));

-- AddForeignKey
ALTER TABLE "notification_deliveries" ADD CONSTRAINT "notification_deliveries_notification_id_fkey" FOREIGN KEY ("notification_id") REFERENCES "notifications"("id") ON DELETE CASCADE ON UPDATE CASCADE;
