import type { AiTokenBudget } from '../ai/ai-token-budget.js';
import { STANDUP_SUMMARY_MAX_WAIT_MS } from './standup-summary-job.js';
import type { StandupSummaryRepository } from './standup-summary.repository.js';

/** The id of a start in the daily limits (UL-1114): each start reserves and is settled on its own. */
export const summaryBudgetId = (runToken: string): string => `sum:${runToken}`;

/**
 * Ends the starts that no job will finish any more (it was lost, or never reached Redis), of one day
 * or of all, and gives back what they did not spend. Returns how many.
 *
 * Not one that a run has claimed: its worker may have paid for a call and died, so nobody knows the
 * cost and its reservation stays until the day ends, as that of a question does.
 */
export async function settleOverdueStarts(
  repository: Pick<StandupSummaryRepository, 'endOverdue'>,
  budget: Pick<AiTokenBudget, 'settle'>,
  runId?: string,
): Promise<number> {
  const before = new Date(Date.now() - STANDUP_SUMMARY_MAX_WAIT_MS);
  const ended = await repository.endOverdue(before, runId);
  for (const { runToken, tokensIn, tokensOut } of ended) {
    await budget.settle(summaryBudgetId(runToken), tokensIn + tokensOut);
  }
  return ended.length;
}
