-- Sign in with Apple (UL-522): Apple's refresh token per authorization, encrypted, kept only to
-- revoke the authorization when the account is deleted (App Store guideline 5.1.1(v)).
CREATE TABLE "apple_refresh_tokens" (
    "id" UUID NOT NULL DEFAULT uuidv7(),
    "user_id" UUID NOT NULL,
    "provider_account_id" TEXT NOT NULL,
    "client_id" TEXT NOT NULL,
    "token_encrypted" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "apple_refresh_tokens_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "apple_refresh_tokens_user_id_provider_account_id_client_id_key" ON "apple_refresh_tokens"("user_id", "provider_account_id", "client_id");

-- AddForeignKey
ALTER TABLE "apple_refresh_tokens" ADD CONSTRAINT "apple_refresh_tokens_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
