// UL-848: the reads of the line of waiting AI requests, on real Postgres: what they answer, and that
// the partial index serves them whatever the size of the table.
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { PrismaService } from '../../src/core/prisma/prisma.service.js';
import { Prisma } from '../../src/generated/prisma/client.js';
import {
  type AiRequestRow,
  AiRequestsRepository,
} from '../../src/modules/ai/ai-requests.repository.js';
import { DEFAULT_AUTHOR_ID } from '../../src/modules/messages/default-author.js';
import { useStand } from './support/stand.js';

const stand = useStand({ instances: ['test-api-1'], realtime: false });
const repository = () => new AiRequestsRepository(stand.prisma as unknown as PrismaService);
const AT = Date.parse('2027-01-01T12:00:00Z');

type Row = Pick<AiRequestRow, 'id' | 'priority' | 'status' | 'createdAt' | 'startedAt'>;

/** Rows of every status, two priorities and few times, so that many of them are equal. */
async function fill(count: number): Promise<Row[]> {
  const slug = `ul848-${randomUUID().slice(0, 8)}`;
  const { id: workspaceId } = await stand.prisma.workspace.create({ data: { name: slug, slug } });
  const statuses = ['QUEUED', 'QUEUED', 'RUNNING', 'DONE', 'ERROR', 'CANCELLED'] as const;
  await stand.prisma.aiRequest.createMany({
    data: Array.from({ length: count }, (_, i) => ({
      ...{ userId: DEFAULT_AUTHOR_ID, workspaceId, kind: 'CATCHUP' as const, scope: {} },
      clientRequestId: randomUUID(),
      priority: i % 3 === 0 ? 1 : 5,
      status: statuses[i % statuses.length]!,
      createdAt: new Date(AT + (i % 7)),
      startedAt: statuses[i % statuses.length] === 'RUNNING' ? new Date(AT) : null,
    })),
  });
  return stand.prisma.aiRequest.findMany();
}

const byAge = (a: Row, b: Row) =>
  a.createdAt.getTime() - b.createdAt.getTime() || (a.id < b.id ? -1 : 1);

describe('the line of QUEUED requests', () => {
  it('gives each its place by priority, age and id, and none to the others', async () => {
    const rows = await fill(90);
    const line = rows
      .filter(({ status }) => status === 'QUEUED')
      .sort((a, b) => a.priority - b.priority || byAge(a, b))
      .map(({ id }) => id);
    expect(line.length).toBeGreaterThan(20);

    for (const row of rows) {
      const place = line.indexOf(row.id) + 1;
      expect(await repository().queuePosition(row as AiRequestRow)).toBe(place || null);
    }
  });

  it('is read by the sweep oldest first, page after page', async () => {
    const rows = await fill(90);
    const before = new Date(AT + 5);
    for (const status of ['QUEUED', 'RUNNING'] as const) {
      const expected = rows
        .filter((row) => row.status === status && (row.startedAt ?? row.createdAt) < before)
        .sort(byAge)
        .map(({ id, createdAt, startedAt }) => ({
          ...{ id, createdAt, startedAt, userId: DEFAULT_AUTHOR_ID },
        }));

      const found = [];
      for (;;) {
        const page = await repository().listOpenBefore(status, before, 4, found.at(-1));
        found.push(...page);
        if (page.length < 4) break;
      }
      expect(found).toEqual(expected);
    }
  });

  it('comes from its partial index, both reads', async () => {
    const rows = await fill(30);
    const sent: Prisma.Sql[] = [];
    const listening = new AiRequestsRepository({
      $queryRaw: (strings: TemplateStringsArray, ...values: unknown[]) => {
        sent.push(Prisma.sql(strings, ...values));
        return Promise.resolve([]);
      },
    } as unknown as PrismaService);
    await listening.queuePosition(rows[0] as AiRequestRow);
    await listening.listOpenBefore('QUEUED', new Date(AT + 5), 200);
    await listening.listOpenBefore('QUEUED', new Date(AT + 5), 200, rows[0]);
    expect(sent).toHaveLength(3);

    for (const sql of sent) {
      const plan = await stand.prisma.$transaction(async (tx) => {
        // The table of a test is too small for an index to be worth it.
        await tx.$executeRaw`SET LOCAL enable_seqscan = off`;
        return tx.$queryRaw<Record<string, string>[]>`EXPLAIN ${sql}`;
      });
      const text = plan.map((line) => line['QUERY PLAN']).join('\n');
      expect(text).toContain('ai_requests_queued_idx');
      expect(text).not.toContain('Seq Scan');
    }
  });
});
