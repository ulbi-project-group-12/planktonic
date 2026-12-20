import type { Queue } from 'bullmq';
import { expect, it, vi } from 'vitest';
import { TwoFactorRecoveryQueue } from './two-factor-recovery.queue.js';

it('removes both jobs of a cancelled recovery and survives a Redis failure (UL-811)', async () => {
  const remove = vi.fn<Queue['remove']>().mockResolvedValue(1);
  const queue = new TwoFactorRecoveryQueue({ remove } as never);

  await queue.removeOrLeaveAsNoop('recovery-1');
  expect(remove.mock.calls).toEqual([['complete-recovery-1'], ['activate-recovery-1']]);

  remove.mockRejectedValue(new Error('redis is gone'));
  await expect(queue.removeOrLeaveAsNoop('recovery-1')).resolves.toBeUndefined();
});
