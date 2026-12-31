-- UL-1098: which session the join tokens of the current voice generation were signed for. Nullable,
-- without a default or a foreign key: no table rewrite and no lock on "sessions", and the previous
-- version neither reads nor writes it. NULL means unknown (a token from before this column) or that
-- no token of the generation was signed yet.
ALTER TABLE "voice_access_states" ADD COLUMN "session_id" UUID;
