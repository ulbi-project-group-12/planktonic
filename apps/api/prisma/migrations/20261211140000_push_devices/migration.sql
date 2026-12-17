-- Push devices of the native apps (UL-496): one row per APNs or FCM token, owned by the session
-- that registered it. Ending the session drops its rows: see the trigger at the end.

-- CreateEnum
CREATE TYPE "push_platform" AS ENUM ('IOS', 'ANDROID');

-- CreateTable
CREATE TABLE "push_devices" (
    "id" UUID NOT NULL DEFAULT uuidv7(),
    "user_id" UUID NOT NULL,
    "session_id" UUID NOT NULL,
    "platform" "push_platform" NOT NULL,
    "token" TEXT NOT NULL,
    "app_version" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_seen_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "push_devices_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "push_devices_token_key" ON "push_devices"("token");

-- CreateIndex
CREATE INDEX "push_devices_user_id_idx" ON "push_devices"("user_id");

-- CreateIndex
CREATE INDEX "push_devices_session_id_idx" ON "push_devices"("session_id");

-- AddForeignKey
ALTER TABLE "push_devices" ADD CONSTRAINT "push_devices_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "push_devices" ADD CONSTRAINT "push_devices_session_id_fkey" FOREIGN KEY ("session_id") REFERENCES "sessions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Raw SQL below: Prisma does not express triggers, and `prisma migrate dev` does not diff them, so
-- it lives only here (ADR-0003 "Что живёт только в raw SQL").

-- A session ends by setting revoked_at, never by a delete, and it ends from many places (sign-out,
-- the "Devices" screen, refresh-token reuse, a password or email change, enabling two-factor). The
-- database drops the ended session's push devices itself, in the same transaction, so no path can
-- forget it and a signed-out phone stops getting notifications. Registration locks the session row
-- (FOR NO KEY UPDATE) while it writes, so a device cannot slip in after a concurrent revoke.
CREATE FUNCTION "push_devices_drop_on_session_revoke"() RETURNS trigger
    LANGUAGE plpgsql AS $$
BEGIN
    DELETE FROM "push_devices" WHERE "session_id" = NEW."id";
    RETURN NULL;
END;
$$;

CREATE TRIGGER "push_devices_drop_on_session_revoke"
    AFTER UPDATE OF "revoked_at" ON "sessions"
    FOR EACH ROW
    WHEN (OLD."revoked_at" IS NULL AND NEW."revoked_at" IS NOT NULL)
    EXECUTE FUNCTION "push_devices_drop_on_session_revoke"();
