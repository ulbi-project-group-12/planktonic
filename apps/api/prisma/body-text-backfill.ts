import type { PrismaClient } from '../src/generated/prisma/client.js';
import { messagePlainText } from '../src/modules/messages/message-plain-text.js';

const DEFAULT_BATCH = 500;

/**
 * Re-projects `body_text` of the messages written before UL-363 through `messagePlainText` (until
 * then it was the body verbatim, markup and link addresses included). The generated `search_tsv`
 * follows each update by itself.
 *
 * Idempotent and safe next to a running app: it walks live messages by id in batches, writes only
 * rows whose text changes, and each write is conditional on the `version` it read, so an edit that
 * lands in between (which writes the projection itself) is never overwritten. Returns how many
 * rows it changed.
 */
export async function backfillBodyText(
  prisma: Pick<PrismaClient, 'message'>,
  batch = DEFAULT_BATCH,
): Promise<number> {
  let changed = 0;
  let afterId: string | undefined;
  for (;;) {
    const rows = await prisma.message.findMany({
      where: { deletedAt: null, ...(afterId === undefined ? {} : { id: { gt: afterId } }) },
      select: { id: true, body: true, bodyText: true, version: true },
      orderBy: { id: 'asc' },
      take: batch,
    });
    for (const row of rows) {
      const bodyText = messagePlainText(row.body);
      if (bodyText === row.bodyText) continue;
      const { count } = await prisma.message.updateMany({
        where: { id: row.id, version: row.version, deletedAt: null },
        data: { bodyText },
      });
      changed += count;
    }
    const last = rows.at(-1);
    if (last === undefined || rows.length < batch) return changed;
    afterId = last.id;
  }
}
