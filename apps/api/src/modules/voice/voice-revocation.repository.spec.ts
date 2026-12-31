import { expect, it, vi } from 'vitest';
import { VoiceRevocationRepository } from './voice-revocation.repository.js';

const REVOCATION = '019a8f00-0000-7000-8000-000000000001';

function setup(row: { forced: boolean; completed: boolean }) {
  const tx = {
    $queryRaw: vi.fn((sql: readonly string[]) =>
      Promise.resolve(sql.join('').includes('SELECT forced') ? [row] : [{ cutoff: 7n }]),
    ),
    $executeRaw: vi.fn().mockResolvedValue(1),
  };
  const repository = new VoiceRevocationRepository({
    $transaction: (work: (client: unknown) => Promise<unknown>) => work(tx),
  } as never);
  vi.spyOn(repository, 'readAccessFacts').mockResolvedValue({} as never);
  const run = vi.fn().mockResolvedValue(undefined);
  return { tx, run, go: () => repository.withLockedBareRevocation('c', 'u', REVOCATION, run) };
}

it('runs a pending revocation with `forced` read under the lock, then completes it', async () => {
  const { tx, run, go } = setup({ forced: true, completed: false });
  await go();
  expect(run).toHaveBeenCalledExactlyOnceWith(tx, {}, expect.anything(), true);
  expect(tx.$executeRaw).toHaveBeenCalledOnce();
});

it('does not run a revocation that another copy of the job completed meanwhile (UL-565)', async () => {
  const { tx, run, go } = setup({ forced: true, completed: true });
  await go();
  expect(run).not.toHaveBeenCalled();
  expect(tx.$executeRaw).not.toHaveBeenCalled();
});
