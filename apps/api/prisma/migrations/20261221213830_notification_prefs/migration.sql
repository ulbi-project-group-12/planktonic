-- Channel notification levels (UL-348, docs/notifications.md A4). A new table only: the previous
-- release, which still runs during the deploy, does not see it.

-- CreateEnum
CREATE TYPE "notification_pref_scope" AS ENUM ('CHANNEL', 'PROJECT');

-- CreateEnum
CREATE TYPE "notification_level" AS ENUM ('ALL', 'MENTIONS', 'NONE');

-- CreateTable
CREATE TABLE "notification_prefs" (
    "id" UUID NOT NULL DEFAULT uuidv7(),
    "user_id" UUID NOT NULL,
    "scope_type" "notification_pref_scope" NOT NULL,
    "scope_id" UUID NOT NULL,
    "level" "notification_level" NOT NULL,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "notification_prefs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "notification_prefs_user_id_scope_type_scope_id_key" ON "notification_prefs"("user_id", "scope_type", "scope_id");

-- AddForeignKey
ALTER TABLE "notification_prefs" ADD CONSTRAINT "notification_prefs_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

