-- The provider's username is always known at link time (the OAuth callback reads the profile),
-- and the contract shows it as a non-empty string: the nullable column was a schema mistake.
ALTER TABLE "external_accounts" ALTER COLUMN "provider_login" SET NOT NULL;
