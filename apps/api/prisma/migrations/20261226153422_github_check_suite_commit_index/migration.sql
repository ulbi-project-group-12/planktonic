-- UL-1033: the stored results of the checks of one commit, newest first (`storedResultsQuery`).
-- Raw SQL: Prisma expresses neither a partial index nor one on an expression. A plain build blocks
-- new deliveries while it runs: the table is empty on every stack without a GitHub App. The previous
-- version is not affected.
CREATE INDEX "github_deliveries_check_suite_commit_idx"
    ON "github_deliveries"(("payload" #>> '{check_suite,head_sha}'), "received_at")
    WHERE "event" = 'check_suite' AND "action" = 'completed';
