-- UL-910: the unread count of a person reads only their unread notifications; without this index it
-- reads every notification they ever got. A plain CREATE INDEX blocks writes to the table (not reads)
-- while it builds: the table is empty on staging and not on production yet, so that is a moment. The
-- previous version is not affected.

-- CreateIndex
CREATE INDEX "notifications_user_id_unread_idx" ON "notifications"("user_id") WHERE (read_at IS NULL);
