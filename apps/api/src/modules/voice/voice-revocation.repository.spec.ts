import { expect, it, vi } from 'vitest';
import { VoiceRevocationRepository } from './voice-revocation.repository.js';

const REVOCATION = '019a8f00-0000-7000-8000-000000000001';

const REASON = { forced: false, sessionEnded: true, liveSession: true };

function setup(row: typeof REASON & { completed: boolean }, outcome: 'done' | 'watching' = 'done') {
  const tx = {
    $queryRaw: vi.fn((sql: readonly string[]) =>
      Promise.resolve(sql.join('').includes('SELECT r.forced') ? [row] : [{ cutoff: 7n }]),
    ),
    $executeRaw: vi.fn().mockResolvedValue(1),
  };
  const repository = new VoiceRevocationRepository({
    $transaction: (work: (client: unknown) => Promise<unknown>) => work(tx),
  } as never);
  vi.spyOn(repository, 'readAccessFacts').mockResolvedValue({} as never);
  const run = vi.fn().mockResolvedValue(outcome);
  return { tx, run, go: () => repository.withLockedBareRevocation('c', 'u', REVOCATION, run) };
}

it('runs a pending revocation with what it read under the lock, then completes it', async () => {
  const { tx, run, go } = setup({ ...REASON, completed: false });
  await expect(go()).resolves.toBe('completed');
  expect(run).toHaveBeenCalledExactlyOnceWith(tx, {}, 7n, expect.objectContaining(REASON));
  expect(tx.$executeRaw).toHaveBeenCalledOnce();
});

it('leaves a revocation open while its call is watched (UL-1098)', async () => {
  const { tx, go } = setup({ ...REASON, completed: false }, 'watching');
  await expect(go()).resolves.toBe('watching');
  expect(tx.$executeRaw).not.toHaveBeenCalled();
});

it('does not run a revocation that another copy of the job completed meanwhile (UL-565)', async () => {
  const { tx, run, go } = setup({ ...REASON, completed: true });
  await go();
  expect(run).not.toHaveBeenCalled();
  expect(tx.$executeRaw).not.toHaveBeenCalled();
});

it('a rotation leaves the new generation without a session (UL-1098)', async () => {
  const $executeRaw = vi
    .fn<(sql: readonly string[], ...values: unknown[]) => Promise<number>>()
    .mockResolvedValue(1);
  await new VoiceRevocationRepository({} as never).rotateGenerations(
    { $executeRaw } as never,
    [REVOCATION],
    'u',
  );
  expect($executeRaw.mock.calls[0]![0].join('?')).toContain('session_id = NULL');
});

it('looks for the generations of the ended sessions among those of this user only (UL-1098)', async () => {
  const $queryRaw = vi
    .fn<(sql: readonly string[], ...values: unknown[]) => Promise<unknown[]>>()
    .mockResolvedValue([]);
  await new VoiceRevocationRepository({} as never).listSessionGenerations(
    { $queryRaw } as never,
    'user',
    ['s1', 's2'],
  );
  const [sql, ...values] = $queryRaw.mock.calls[0]!;
  expect(
    sql.join('?').match(/user_id = \?::uuid AND session_id = ANY\(\?::uuid\[\]\)/g),
  ).toHaveLength(2);
  expect(values).toEqual(['user', ['s1', 's2'], 'user', ['s1', 's2']]);
});

it('takes an open revocation of either protocol for watched once a session has ended (UL-1098)', async () => {
  const $queryRaw = vi
    .fn<(sql: readonly string[], ...values: unknown[]) => Promise<unknown[]>>()
    .mockResolvedValue([{ id: 'r', channelId: 'c', generation: 2n, watched: true }]);
  const pending = await new VoiceRevocationRepository({} as never).listPendingRevocationGenerations(
    { $queryRaw } as never,
    'user',
    ['c'],
  );
  expect(pending).toEqual(new Map([['c:2', { id: 'r', watched: true }]]));
  expect($queryRaw.mock.calls[0]![0].join('?')).not.toContain('protocol_version');
});
