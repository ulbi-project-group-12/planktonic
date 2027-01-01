import { Prisma } from '../../generated/prisma/client.js';

/**
 * Takes the words of a standup answer out of the day's summary (UL-407). Call it in every
 * transaction that changes or deletes the text of an answer: the summary is a copy of that text, and
 * the whole of it goes, as one point may join the words of two people.
 *
 * A summary that is being made again only loses its old sections: its job reads the answers afresh.
 *
 * The caller holds the channel row `FOR NO KEY UPDATE`, as `StandupSummaryRepository.store` and
 * `start` do in their way, so no summary of the old text is half-way. Lock order: channel, then
 * `standup_summaries`.
 */
export async function removeFromStandupSummaries(
  tx: Prisma.TransactionClient,
  messageId: string,
): Promise<void> {
  const sourceMessageIds = { has: messageId };
  await tx.standupSummary.updateMany({
    where: { sourceMessageIds, status: 'PENDING' },
    data: { sections: Prisma.DbNull, sources: [], sourceMessageIds: [], generatedAt: null },
  });
  await tx.standupSummary.deleteMany({ where: { sourceMessageIds } });
}
