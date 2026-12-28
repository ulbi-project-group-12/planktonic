-- UL-315 (ADR-0011): a connected repository starts with the readers of its notification channel.

-- AlterTable
ALTER TABLE "project_repos" ALTER COLUMN "visibility" SET DEFAULT 'CHANNEL';

-- Nothing could choose a visibility before UL-315, so every `PROJECT` here is the old default and
-- nobody's decision. One small row per project.
UPDATE "project_repos" SET "visibility" = 'CHANNEL' WHERE "visibility" = 'PROJECT';
