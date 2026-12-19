-- messages_unread_own_index

-- UL-787: unread counts subtract only the caller's own messages above their read pointer.
-- Equality on channel and author with a range on seq uses this index as one range scan,
-- instead of walking every message of the unread seq span. Thread replies have no channel seq
-- and can never match the range, so the index is partial.
CREATE INDEX "messages_unread_own_idx" ON "messages" ("channel_id", "author_id", "seq")
WHERE "seq" IS NOT NULL;
