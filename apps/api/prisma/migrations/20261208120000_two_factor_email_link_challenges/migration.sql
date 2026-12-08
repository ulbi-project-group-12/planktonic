CREATE TYPE "two_factor_login_challenge_kind" AS ENUM ('PASSWORD', 'EMAIL_LINK');

ALTER TABLE "two_factor_login_challenges"
  ALTER COLUMN "password_hash" DROP NOT NULL,
  ADD COLUMN "kind" "two_factor_login_challenge_kind";

UPDATE "two_factor_login_challenges" SET "kind" = 'PASSWORD';

ALTER TABLE "two_factor_login_challenges"
  ALTER COLUMN "kind" SET NOT NULL,
  ADD CONSTRAINT "two_factor_login_challenges_kind_password_hash_check"
    CHECK (
      ("kind" = 'PASSWORD' AND "password_hash" IS NOT NULL)
      OR ("kind" = 'EMAIL_LINK' AND "password_hash" IS NULL)
    );
