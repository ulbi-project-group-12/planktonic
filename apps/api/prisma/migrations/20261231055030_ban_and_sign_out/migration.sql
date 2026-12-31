-- UL-565: why a platform admin closed the account. A nullable column without a default: no table
-- rewrite, and the previous version neither reads nor writes it.

-- AlterTable
ALTER TABLE "users" ADD COLUMN "deactivation_reason" TEXT;

-- A call ended by a ban or a sign-out everywhere, whether or not its person may still read the channel.
ALTER TABLE "voice_access_revocations" ADD COLUMN "forced" BOOLEAN NOT NULL DEFAULT false;
-- The generation of the last join token: tells a new call from one a forced revocation has to end.
ALTER TABLE "voice_access_states" ADD COLUMN "signed_generation" BIGINT;
