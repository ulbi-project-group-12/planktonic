// The time limit of the AI search (UL-1082) against the real Prisma client, driver adapter and pg
// pool. Real Postgres: ai-retrieval.int-spec.ts.
import { setTimeout as sleep } from 'node:timers/promises';
import type { ConfigService } from '@nestjs/config';
import { afterEach, describe, expect, it } from 'vitest';
import { PostgresStandIn, type Statement } from '../../../../test/fixtures/postgres-stand-in.js';
import type { Env } from '../../../core/config/env.js';
import { PrismaService } from '../../../core/prisma/prisma.service.js';
import { AiSearchTimeoutError } from '../ai-errors.js';
import { AI_SEARCH_TIMEOUT_MS, AiRetrievalRepository } from './ai-retrieval.repository.js';

const SEARCH = {
  workspaceId: '00000000-0000-7000-8000-000000000001',
  model: 'model',
  channelIds: ['00000000-0000-7000-8000-000000000003'],
  projectIds: [],
  vector: [1, 0],
  text: 'marker-question',
};
const METHODS = ['findNearest', 'findByText', 'findHybrid'] as const;

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function open(timeoutMs?: number) {
  const postgres = await PostgresStandIn.start();
  cleanups.push(() => postgres.stop());
  const config = { get: () => postgres.url } as unknown as ConfigService<Env, true>;
  const client = new PrismaService(config);
  cleanups.push(() => client.onApplicationShutdown());
  return { postgres, repository: new AiRetrievalRepository(client, timeoutMs) };
}

const isSearch = ({ sql }: Statement) => sql.includes('FROM ai_chunks');

describe('the time limit of the AI search', () => {
  it.each(METHODS)('%s runs as one statement under the limit, then commits', async (method) => {
    const { postgres, repository } = await open();

    await expect(repository[method](SEARCH)).resolves.toEqual([]);

    const [begin, limit, search, end, ...rest] = postgres.statements;
    expect(begin?.sql).toMatch(/^BEGIN/);
    expect(limit?.sql).toContain("set_config('statement_timeout', $1, true)");
    expect(limit?.params).toEqual([String(AI_SEARCH_TIMEOUT_MS)]);
    expect(isSearch(search!)).toBe(true);
    expect(end?.sql).toBe('COMMIT');
    expect(rest).toEqual([]);
  });

  it.each(METHODS)(
    '%s cancelled by Postgres ends in AiSearchTimeoutError and frees its connection',
    async (method) => {
      const { postgres, repository } = await open();
      postgres.answer = (statement) => (isSearch(statement) ? { sqlstate: '57014' } : 'ok');

      const error: unknown = await repository[method](SEARCH).catch((thrown: unknown) => thrown);

      expect(error).toBeInstanceOf(AiSearchTimeoutError);
      // Neither the message nor a cause may carry the question.
      expect(error).not.toHaveProperty('cause');
      expect(String(error)).not.toContain('marker-question');
      expect(postgres.sql().at(-1)).toBe('ROLLBACK');

      postgres.answer = () => 'ok';
      await expect(repository[method](SEARCH)).resolves.toEqual([]);
      expect(new Set(postgres.statements.map(({ connection }) => connection))).toEqual(
        new Set([1]),
      );
    },
  );

  it('ends a transaction that outlived the limit the same way', async () => {
    const { postgres, repository } = await open(100);
    postgres.answer = async (statement): Promise<'ok'> => {
      if (isSearch(statement)) await sleep(1500);
      return 'ok';
    };

    await expect(repository.findHybrid(SEARCH)).rejects.toBeInstanceOf(AiSearchTimeoutError);
  });

  it('lets any other database error through', async () => {
    const { postgres, repository } = await open();
    postgres.answer = (statement) => (isSearch(statement) ? { sqlstate: '42P01' } : 'ok');

    await expect(repository.findHybrid(SEARCH)).rejects.toMatchObject({ code: 'P2010' });
  });
});
