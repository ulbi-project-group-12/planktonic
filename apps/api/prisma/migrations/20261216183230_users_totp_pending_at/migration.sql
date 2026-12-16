-- AlterTable
ALTER TABLE "users"
    ADD COLUMN "totp_pending_at" TIMESTAMPTZ(3);

-- Raw SQL: the lazy sweep reads only unconfirmed drafts, which stay few, so the partial index
-- stays small however many users the table keeps.
CREATE INDEX "users_totp_pending_at_idx" ON "users"("totp_pending_at")
    WHERE "totp_enabled_at" IS NULL AND "totp_secret_encrypted" IS NOT NULL;
