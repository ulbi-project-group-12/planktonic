-- Sign-in with GitHub (UL-160): external provider accounts linked to users, and the revocation
-- markers of unlinked ones. One migration for the whole unreleased feature (it replaces three
-- that were never deployed: the table, the NOT NULL fix of provider_login, the tombstones).

-- CreateTable
-- provider_login is the provider's username, always known at link time (the OAuth callback reads
-- the profile) and shown by the contract as a non-empty string.
CREATE TABLE "external_accounts" (
    "id" UUID NOT NULL DEFAULT uuidv7(),
    "user_id" UUID NOT NULL,
    "provider" TEXT NOT NULL,
    "provider_account_id" TEXT NOT NULL,
    "provider_login" TEXT NOT NULL,
    "email" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "external_accounts_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "external_accounts_provider_provider_account_id_key" ON "external_accounts"("provider", "provider_account_id");

-- CreateIndex
CREATE UNIQUE INDEX "external_accounts_user_id_provider_key" ON "external_accounts"("user_id", "provider");

-- AddForeignKey
ALTER TABLE "external_accounts" ADD CONSTRAINT "external_accounts_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Unlinking is a revocation: the verified-email auto-link of a sign-in must not silently restore
-- a removed provider account. The tombstone is what survives the deletion of the link itself; a
-- deliberate re-link in the settings lifts it.
CREATE TABLE "external_account_tombstones" (
    "user_id" UUID NOT NULL,
    "provider" TEXT NOT NULL,
    "provider_account_id" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),

    CONSTRAINT "external_account_tombstones_pkey" PRIMARY KEY ("user_id", "provider", "provider_account_id")
);

ALTER TABLE "external_account_tombstones"
    ADD CONSTRAINT "external_account_tombstones_user_id_fkey"
    FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
