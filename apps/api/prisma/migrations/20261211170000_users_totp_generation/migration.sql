-- Identity of a user's 2FA setting (UL-482). Setup, enable and disable bump it; re-encrypting the
-- TOTP secret under a new key does not, so a key rotation no longer refuses in-flight sign-ins and
-- settings changes that bound their verified factor to the ciphertext.

-- AlterTable
ALTER TABLE "users" ADD COLUMN "totp_generation" INTEGER NOT NULL DEFAULT 0;
