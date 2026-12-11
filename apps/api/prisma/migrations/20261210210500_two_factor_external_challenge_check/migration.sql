-- UL-526: the challenge kind check still allowed only PASSWORD and EMAIL_LINK, so every
-- EXTERNAL (Google, Apple) second-factor challenge failed to insert. A separate migration:
-- Postgres refuses a new enum value in the transaction that added it.
ALTER TABLE "two_factor_login_challenges"
  DROP CONSTRAINT "two_factor_login_challenges_kind_password_hash_check",
  ADD CONSTRAINT "two_factor_login_challenges_kind_password_hash_check"
    CHECK (
      ("kind" = 'PASSWORD' AND "password_hash" IS NOT NULL)
      OR ("kind" IN ('EMAIL_LINK', 'EXTERNAL') AND "password_hash" IS NULL)
    );
