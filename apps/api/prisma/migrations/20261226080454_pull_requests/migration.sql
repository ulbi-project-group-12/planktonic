-- One record per pull request of a connected repository (UL-322); new and empty. The unique index
-- also serves the foreign key; the rows go with the connection. The two new columns of existing
-- tables are ones the previous version neither reads nor has to write.

-- CreateEnum
CREATE TYPE "pr_state" AS ENUM ('OPEN', 'CLOSED', 'MERGED');

-- AlterTable
ALTER TABLE "project_repos" ADD COLUMN     "github_updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT date_trunc('second'::text, now());

-- AlterTable
ALTER TABLE "github_deliveries" ADD COLUMN     "applied_at" TIMESTAMPTZ(3);

-- CreateTable
CREATE TABLE "pull_requests" (
    "id" UUID NOT NULL DEFAULT uuidv7(),
    "project_repo_id" UUID NOT NULL,
    "number" INTEGER NOT NULL,
    "github_id" BIGINT NOT NULL,
    "title" VARCHAR(1000) NOT NULL,
    "url" VARCHAR(500) NOT NULL,
    "author_login" VARCHAR(100),
    "author_github_id" BIGINT,
    "state" "pr_state" NOT NULL,
    "draft" BOOLEAN NOT NULL,
    "head_ref" VARCHAR(255) NOT NULL,
    "head_sha" VARCHAR(64) NOT NULL,
    "base_ref" VARCHAR(255) NOT NULL,
    "is_revert" BOOLEAN NOT NULL,
    "is_fork" BOOLEAN NOT NULL,
    "is_bot" BOOLEAN NOT NULL,
    "github_updated_at" TIMESTAMPTZ(3) NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "pull_requests_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "pull_requests_project_repo_id_number_key" ON "pull_requests"("project_repo_id", "number");

-- AddForeignKey
ALTER TABLE "pull_requests" ADD CONSTRAINT "pull_requests_project_repo_id_fkey" FOREIGN KEY ("project_repo_id") REFERENCES "project_repos"("id") ON DELETE CASCADE ON UPDATE CASCADE;

