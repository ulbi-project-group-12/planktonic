import { HttpException } from '@nestjs/common';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AccessService } from '../../core/access/access.service.js';
import type { PrismaService } from '../../core/prisma/prisma.service.js';
import { TaskNumbersRepository } from './task-numbers.repository.js';
import { TaskNumbersService } from './task-numbers.service.js';

const USER = { id: '00000000-0000-7000-8000-000000000001' };
const SCOPE = {
  workspaceId: '00000000-0000-7000-8000-000000000002',
  projectId: '00000000-0000-7000-8000-000000000003',
};
const FROM = new Date('2026-12-14T00:00:00.000Z');
const TO = new Date('2026-12-21T00:00:00.000Z');

const access = { can: vi.fn<AccessService['can']>() };
const queryRaw = vi.fn<() => Promise<unknown[]>>();
const count = vi.fn<() => Promise<number>>();
const transaction = vi.fn<(read: (tx: unknown) => unknown, options: unknown) => unknown>((read) =>
  read({ $queryRaw: queryRaw }),
);
const repository = new TaskNumbersRepository({
  $transaction: transaction,
  project: { count },
} as unknown as PrismaService);
const service = new TaskNumbersService(repository, access as unknown as AccessService);

beforeEach(() => {
  vi.clearAllMocks();
  access.can.mockReset();
  queryRaw.mockResolvedValue([]);
  count.mockResolvedValue(1);
});

async function statusOf(promise: Promise<unknown>): Promise<number | undefined> {
  const error: unknown = await promise.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  return error instanceof HttpException ? error.getStatus() : undefined;
}

describe('TaskNumbersService.forReader', () => {
  it('answers 404 for an invisible project and reads no tasks', async () => {
    access.can.mockResolvedValue(false);
    expect(await statusOf(service.forReader(USER, SCOPE, FROM, TO))).toBe(404);
    expect(queryRaw).not.toHaveBeenCalled();
  });

  it('answers 404 for a project of another workspace', async () => {
    access.can.mockResolvedValue(true);
    count.mockResolvedValue(0);
    expect(await statusOf(service.forReader(USER, SCOPE, FROM, TO))).toBe(404);
    expect(queryRaw).not.toHaveBeenCalled();
  });

  it('answers 403 without task access and reads no tasks', async () => {
    access.can.mockImplementation((_user, permission) =>
      Promise.resolve(permission === 'project.read'),
    );
    expect(await statusOf(service.forReader(USER, SCOPE, FROM, TO))).toBe(403);
    expect(queryRaw).not.toHaveBeenCalled();
  });

  it('asks for both permissions in the scope of the project', async () => {
    access.can.mockResolvedValue(true);
    await expect(service.forReader(USER, SCOPE, FROM, TO)).resolves.toEqual({
      closed: { count: 0, tasks: [] },
      blockers: { count: 0, tasks: [] },
    });
    expect(access.can.mock.calls).toEqual([
      [USER, 'project.read', SCOPE],
      [USER, 'project.task.read', SCOPE],
    ]);
  });
});

describe('the period of TaskNumbersRepository.forProject', () => {
  const day = 86_400_000;
  const after = (ms: number) => new Date(FROM.getTime() + ms);

  it.each([
    ['empty', FROM],
    ['reversed', after(-1)],
    ['longer than 93 days', after(93 * day + 1)],
    ['of an invalid date', new Date(Number.NaN)],
  ])('refuses a period that is %s', async (_name, to) => {
    await expect(repository.forProject(SCOPE.projectId, FROM, to)).rejects.toThrow(RangeError);
    expect(queryRaw).not.toHaveBeenCalled();
  });

  it('reads both lists from one snapshot', async () => {
    await repository.forProject(SCOPE.projectId, FROM, after(day));
    expect(queryRaw).toHaveBeenCalledTimes(2);
    expect(transaction).toHaveBeenCalledExactlyOnceWith(expect.any(Function), {
      isolationLevel: 'RepeatableRead',
      timeout: 10_000,
    });
  });

  it.each([
    // Q4 2026 in Europe/Berlin: the clocks go back inside it, so it is 92 days and an hour.
    ['a quarter with a clock change', '2026-09-30T22:00:00.000Z', '2026-12-31T23:00:00.000Z'],
    ['exactly 93 days', '2026-10-01T00:00:00.000Z', '2027-01-02T00:00:00.000Z'],
  ])('takes %s', async (_name, from, to) => {
    await expect(
      repository.forProject(SCOPE.projectId, new Date(from), new Date(to)),
    ).resolves.toBeDefined();
  });
});
