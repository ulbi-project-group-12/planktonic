-- Reviews, requested reviewers and checks of a pull request (UL-323). The new columns are empty for
-- the records that exist and fill with their next events. The previous version does not write them.

-- CreateEnum
CREATE TYPE "pr_review_state" AS ENUM ('APPROVED', 'CHANGES_REQUESTED');

-- CreateEnum
CREATE TYPE "pr_ci_state" AS ENUM ('SUCCESS', 'FAILURE', 'NEUTRAL');

-- AlterTable
ALTER TABLE "pull_requests" ADD COLUMN     "ci_state" "pr_ci_state",
ADD COLUMN     "ci_suites" JSONB NOT NULL DEFAULT '{}',
ADD COLUMN     "review_state" "pr_review_state",
ADD COLUMN     "reviews" JSONB NOT NULL DEFAULT '{}';

-- CreateTable
CREATE TABLE "pull_request_review_requests" (
    "pull_request_id" UUID NOT NULL,
    "github_user_id" BIGINT NOT NULL,
    "login" VARCHAR(100) NOT NULL,

    CONSTRAINT "pull_request_review_requests_pkey" PRIMARY KEY ("pull_request_id","github_user_id")
);

-- CreateIndex
CREATE INDEX "pull_request_review_requests_github_user_id_idx" ON "pull_request_review_requests"("github_user_id");

-- CreateIndex
CREATE INDEX "pull_requests_project_repo_id_head_sha_idx" ON "pull_requests"("project_repo_id", "head_sha");

-- AddForeignKey
ALTER TABLE "pull_request_review_requests" ADD CONSTRAINT "pull_request_review_requests_pull_request_id_fkey" FOREIGN KEY ("pull_request_id") REFERENCES "pull_requests"("id") ON DELETE CASCADE ON UPDATE CASCADE;

