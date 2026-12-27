-- The repository connected to a project (UL-314); new and empty. The unique indexes are the rule:
-- one repository per project and one project per repository.

-- CreateEnum
CREATE TYPE "repo_visibility" AS ENUM ('PROJECT', 'CHANNEL');

-- CreateTable
CREATE TABLE "project_repos" (
    "id" UUID NOT NULL DEFAULT uuidv7(),
    "project_id" UUID NOT NULL,
    "installation_id" BIGINT NOT NULL,
    "repo_id" BIGINT NOT NULL,
    "full_name" VARCHAR(200) NOT NULL,
    "is_private" BOOLEAN NOT NULL,
    "notify_channel_id" UUID,
    "visibility" "repo_visibility" NOT NULL DEFAULT 'PROJECT',
    "rules" JSONB NOT NULL DEFAULT '{}',
    "connected_by_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "project_repos_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "project_repos_project_id_key" ON "project_repos"("project_id");

-- CreateIndex
CREATE UNIQUE INDEX "project_repos_repo_id_key" ON "project_repos"("repo_id");

-- CreateIndex
CREATE INDEX "project_repos_installation_id_idx" ON "project_repos"("installation_id");

-- CreateIndex
CREATE INDEX "project_repos_notify_channel_id_idx" ON "project_repos"("notify_channel_id");

-- AddForeignKey
ALTER TABLE "project_repos" ADD CONSTRAINT "project_repos_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "project_repos" ADD CONSTRAINT "project_repos_installation_id_fkey" FOREIGN KEY ("installation_id") REFERENCES "github_installations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "project_repos" ADD CONSTRAINT "project_repos_notify_channel_id_fkey" FOREIGN KEY ("notify_channel_id") REFERENCES "channels"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "project_repos" ADD CONSTRAINT "project_repos_connected_by_id_fkey" FOREIGN KEY ("connected_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
