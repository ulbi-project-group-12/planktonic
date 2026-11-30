-- CreateEnum
CREATE TYPE "channel_type" AS ENUM ('PUBLIC', 'PRIVATE', 'DM', 'GROUP');

-- CreateEnum
CREATE TYPE "channel_role" AS ENUM ('ADMIN', 'MEMBER');

-- The prototype seeded a demo channel with messages; the new model requires a workspace, a
-- project and a creator, so those rows go away (UL-178, ADR-0003 решение 3).
DELETE FROM "messages";
DELETE FROM "channels";

-- AlterTable
ALTER TABLE "channels" ADD COLUMN     "archived_at" TIMESTAMPTZ(3),
ADD COLUMN     "created_by_id" UUID NOT NULL,
ADD COLUMN     "dm_key" TEXT,
ADD COLUMN     "project_id" UUID,
ADD COLUMN     "type" "channel_type" NOT NULL,
ADD COLUMN     "workspace_id" UUID NOT NULL,
ALTER COLUMN "id" SET DEFAULT uuidv7(),
ALTER COLUMN "name" DROP NOT NULL,
ALTER COLUMN "description" SET NOT NULL,
ALTER COLUMN "description" SET DEFAULT '';

-- CreateTable
CREATE TABLE "channel_members" (
    "channel_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "role" "channel_role" NOT NULL,

    CONSTRAINT "channel_members_pkey" PRIMARY KEY ("channel_id","user_id")
);

-- CreateIndex
CREATE INDEX "channel_members_user_id_idx" ON "channel_members"("user_id");

-- CreateIndex
CREATE UNIQUE INDEX "channels_dm_key_key" ON "channels"("dm_key");

-- CreateIndex
CREATE INDEX "channels_workspace_id_idx" ON "channels"("workspace_id");

-- CreateIndex
CREATE INDEX "channels_project_id_idx" ON "channels"("project_id");

-- Names of PUBLIC and PRIVATE channels are unique per workspace, case-insensitive; archived
-- channels keep their names so unarchiving cannot collide (ADR-0003, product/db-schema §3.3).
CREATE UNIQUE INDEX "channels_workspace_named_name_key"
    ON "channels" ("workspace_id", lower("name"))
    WHERE "type" IN ('PUBLIC', 'PRIVATE');

-- AddForeignKey
ALTER TABLE "channels" ADD CONSTRAINT "channels_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "channels" ADD CONSTRAINT "channels_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "channels" ADD CONSTRAINT "channels_created_by_id_fkey" FOREIGN KEY ("created_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "channel_members" ADD CONSTRAINT "channel_members_channel_id_fkey" FOREIGN KEY ("channel_id") REFERENCES "channels"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "channel_members" ADD CONSTRAINT "channel_members_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
