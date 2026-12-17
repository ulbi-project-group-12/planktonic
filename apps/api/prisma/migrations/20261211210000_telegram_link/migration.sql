-- Telegram linking (UL-354): the user's bot chat and one-time link tokens (hash only).

-- AlterTable
ALTER TABLE "users" ADD COLUMN     "telegram_chat_id" BIGINT,
ADD COLUMN     "telegram_linked_at" TIMESTAMPTZ(3);

-- CreateTable
CREATE TABLE "telegram_link_tokens" (
    "token_hash" TEXT NOT NULL,
    "user_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "telegram_link_tokens_pkey" PRIMARY KEY ("token_hash")
);

-- CreateIndex
CREATE UNIQUE INDEX "users_telegram_chat_id_key" ON "users"("telegram_chat_id");

-- CreateIndex
CREATE INDEX "telegram_link_tokens_user_id_idx" ON "telegram_link_tokens"("user_id");

-- AddForeignKey
ALTER TABLE "telegram_link_tokens" ADD CONSTRAINT "telegram_link_tokens_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- A chat and its link time are set and cleared together.
ALTER TABLE "users" ADD CONSTRAINT "users_telegram_link_check"
  CHECK (("telegram_chat_id" IS NULL) = ("telegram_linked_at" IS NULL));
