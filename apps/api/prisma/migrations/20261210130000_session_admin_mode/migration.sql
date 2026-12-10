-- ADR-0007 §4 (UL-544): Admin Mode lives on the session. NULL means the mode is closed.
ALTER TABLE "sessions"
  ADD COLUMN "admin_mode_until" TIMESTAMPTZ(3);
