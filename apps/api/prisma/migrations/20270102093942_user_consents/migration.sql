-- What a person accepted before their account was created (UL-759): the versions of the legal
-- texts and the time. Only adds a table: the release before it keeps working on this database.
-- No rows are made for the accounts that already exist, because nobody asked them.

-- CreateEnum
CREATE TYPE "consent_kind" AS ENUM ('PRIVACY_POLICY', 'TERMS');

-- CreateEnum
CREATE TYPE "consent_source" AS ENUM ('REGISTER_EMAIL', 'REGISTER_EXTERNAL');

-- CreateTable
CREATE TABLE "user_consents" (
    "id" UUID NOT NULL DEFAULT uuidv7(),
    "user_id" UUID NOT NULL,
    "kind" "consent_kind" NOT NULL,
    "version" TEXT NOT NULL,
    "accepted_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "source" "consent_source" NOT NULL,
    "locale" TEXT NOT NULL,

    CONSTRAINT "user_consents_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "user_consents_user_id_kind_accepted_at_idx" ON "user_consents"("user_id", "kind", "accepted_at" DESC);

-- AddForeignKey
ALTER TABLE "user_consents" ADD CONSTRAINT "user_consents_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

