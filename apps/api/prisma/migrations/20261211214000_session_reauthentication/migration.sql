-- UL-484: re-authentication of a session before sensitive account changes (enabling 2FA). The
-- window lives on the server-side session row, never in the client's token.
CREATE TYPE "reauth_method" AS ENUM ('PASSWORD', 'EMAIL_CODE');

ALTER TABLE "sessions"
  ADD COLUMN "reauthenticated_at" TIMESTAMPTZ(3),
  ADD COLUMN "reauth_method" "reauth_method",
  ADD COLUMN "reauth_code_hash" TEXT,
  ADD COLUMN "reauth_code_expires_at" TIMESTAMPTZ(3),
  ADD COLUMN "reauth_code_attempts" INTEGER NOT NULL DEFAULT 0;

ALTER TABLE "sessions"
  ADD CONSTRAINT "sessions_reauth_pair_check"
    CHECK (("reauthenticated_at" IS NULL) = ("reauth_method" IS NULL)),
  ADD CONSTRAINT "sessions_reauth_code_pair_check"
    CHECK (("reauth_code_hash" IS NULL) = ("reauth_code_expires_at" IS NULL)),
  ADD CONSTRAINT "sessions_reauth_code_attempts_check"
    CHECK ("reauth_code_attempts" BETWEEN 0 AND 5);
