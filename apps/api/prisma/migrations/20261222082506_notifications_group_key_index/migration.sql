-- A person's last digest of one thread (UL-347) is looked up by (user_id, group_key); without this
-- index each digest reads every notification of every participant. A plain CREATE INDEX blocks writes
-- to the table (not reads) while it builds; the table is new and small, so that is a moment.

-- CreateIndex
CREATE INDEX "notifications_user_id_group_key_idx" ON "notifications"("user_id", "group_key");
