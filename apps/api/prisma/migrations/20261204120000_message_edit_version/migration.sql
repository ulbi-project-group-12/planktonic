-- Adds optimistic-lock version and edit timestamp to messages (UL-195).
-- Existing rows start at version 1 and have no edit time.

ALTER TABLE messages
  ADD COLUMN edited_at TIMESTAMPTZ(3),
  ADD COLUMN version INTEGER NOT NULL DEFAULT 1;
