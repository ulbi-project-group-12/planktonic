import { describe, expect, it, vi } from 'vitest';
import type { PrismaService } from '../../core/prisma/prisma.service.js';
import { limitedTransaction } from './limited-transaction.repository.js';

describe('limitedTransaction', () => {
  it('sets the statement time limit on the transaction before the work runs', async () => {
    const calls: unknown[] = [];
    const tx = {
      $queryRaw: (sql: TemplateStringsArray, ...values: unknown[]) => {
        calls.push([sql.join('?'), ...values]);
        return Promise.resolve([]);
      },
    };
    const prisma = { $transaction: (run: (client: unknown) => unknown) => run(tx) };
    const work = vi.fn(() => {
      calls.push('work');
      return Promise.resolve(7);
    });

    await expect(limitedTransaction(prisma as unknown as PrismaService, work)).resolves.toBe(7);
    expect(work).toHaveBeenCalledExactlyOnceWith(tx);
    expect(calls).toEqual([["SELECT set_config('statement_timeout', ?, true)", '4000'], 'work']);
  });
});
