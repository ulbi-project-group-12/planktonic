-- Unlinking is a revocation (UL-160 review): the verified-email auto-link of a sign-in must not
-- silently restore a removed provider account. The tombstone is what survives the deletion of
-- the link itself; a deliberate re-link in the settings lifts it.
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
