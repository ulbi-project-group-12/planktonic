-- CreateTable
CREATE TABLE "email_verifications" (
    "id" UUID NOT NULL DEFAULT uuidv7(),
    "user_id" UUID NOT NULL,
    "token_hash" TEXT NOT NULL,
    "request_ip" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "used_at" TIMESTAMPTZ(3),
    "superseded_at" TIMESTAMPTZ(3),

    CONSTRAINT "email_verifications_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "email_verifications_token_hash_key" ON "email_verifications"("token_hash");

-- CreateIndex
CREATE INDEX "email_verifications_user_id_created_at_idx" ON "email_verifications"("user_id", "created_at");

-- One live token per user: a resend supersedes the previous one in the same transaction.
CREATE UNIQUE INDEX "email_verifications_live_user_key" ON "email_verifications"("user_id")
    WHERE "used_at" IS NULL AND "superseded_at" IS NULL;

-- AddForeignKey
ALTER TABLE "email_verifications" ADD CONSTRAINT "email_verifications_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Existing accounts are grandfathered as confirmed. Until this migration nothing asked anyone to
-- confirm an address, so a NULL here means "never asked", not "failed to confirm": without this
-- UPDATE the guard would answer 403 auth.email_not_verified to every account that has not signed
-- in by email link yet, and lock the whole production team out on deploy. Accounts registered
-- from now on start unconfirmed and get the letter. All grandfathered rows share the migration's
-- timestamp, which tells them apart from confirmations made by a link.
UPDATE "users" SET "email_verified_at" = CURRENT_TIMESTAMP WHERE "email_verified_at" IS NULL;
