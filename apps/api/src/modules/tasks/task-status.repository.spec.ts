import { describe, expect, it, vi } from 'vitest';
import type { Prisma } from '../../generated/prisma/client.js';
import { recordTaskStatusChange } from './task-status.repository.js';

describe('recordTaskStatusChange', () => {
  it('writes the time of the step itself, which the automatic moves compare (UL-326)', async () => {
    const create = vi.fn(() => Promise.resolve());
    const tx = { taskEvent: { create } } as unknown as Prisma.TransactionClient;
    const column = { id: 'column', name: 'Review', category: 'REVIEW' } as const;
    vi.useFakeTimers({ now: new Date('2026-01-01T00:00:07Z') });
    try {
      const actor = { type: 'USER', id: 'user' } as const;
      await recordTaskStatusChange(tx, { taskId: 'task', actor, from: column, to: column });
    } finally {
      vi.useRealTimers();
    }
    expect(create).toHaveBeenCalledExactlyOnceWith({
      data: expect.objectContaining({ createdAt: new Date('2026-01-01T00:00:07Z') }) as unknown,
    });
  });
});
