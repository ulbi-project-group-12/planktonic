CREATE TYPE "two_factor_login_challenge_kind" AS ENUM ('PASSWORD', 'EMAIL_LINK');

-- The default keeps the previous release's password-login inserts (which do not set "kind")
-- working while its replicas still serve traffic during a rolling deploy (expand/contract).
ALTER TABLE "two_factor_login_challenges"
  ALTER COLUMN "password_hash" DROP NOT NULL,
  ADD COLUMN "kind" "two_factor_login_challenge_kind" NOT NULL DEFAULT 'PASSWORD',
  ADD CONSTRAINT "two_factor_login_challenges_kind_password_hash_check"
    CHECK (
      ("kind" = 'PASSWORD' AND "password_hash" IS NOT NULL)
      OR ("kind" = 'EMAIL_LINK' AND "password_hash" IS NULL)
    );
