-- UL-1098: which session the join tokens of a voice generation were signed for: of the current one on
-- the state, of an ended one on its revocation. Nullable, without a default or a foreign key: no table
-- rewrite and no lock on "sessions", and the previous version neither reads nor writes them. NULL means
-- unknown (from before these columns) or that no token of the generation was signed yet.
ALTER TABLE "voice_access_states" ADD COLUMN "session_id" UUID;
ALTER TABLE "voice_access_revocations" ADD COLUMN "session_id" UUID;

-- Finds the generations an ended session had, and the session of a generation. Empty when it is built,
-- so the lock on writes is short.
CREATE INDEX "voice_access_revocations_session_idx"
  ON "voice_access_revocations" ("user_id", "channel_id", "generation")
  WHERE "session_id" IS NOT NULL;
