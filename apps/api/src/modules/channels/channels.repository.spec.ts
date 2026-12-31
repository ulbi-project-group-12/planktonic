import { describe, expect, it, vi } from 'vitest';
import type { PrismaService } from '../../core/prisma/prisma.service.js';
import { Prisma } from '../../generated/prisma/client.js';
import { ChannelsRepository } from './channels.repository.js';

const A = '0193a4f2-7c1d-7b3e-8f00-00000000000a';
const B = '0193a4f2-7c1d-7b3e-8f00-00000000000b';

/** Changes that lock the channel row first and can meet a workspace removal (UL-767). */
const CHANGES: [string, (repository: ChannelsRepository) => Promise<unknown>][] = [
  ['updateChannel', (r) => r.updateChannel(A, A, A, { name: 'x' }, () => true)],
  ['createInvite', (r) => r.createInvite('team', A, A, B, 1_000)],
  ['acceptInvite', (r) => r.acceptInvite('team', A, A, A)],
  ['revokeInvite', (r) => r.revokeInvite('team', A, A, A)],
  ['removeMember', (r) => r.removeMember('team', A, A, B)],
  ['updateMemberRole', (r) => r.updateMemberRole('team', A, A, B, 'ADMIN')],
  ['leaveChannel', (r) => r.leaveChannel('team', A, A)],
];

describe('ChannelsRepository: a deadlock victim runs again (UL-767)', () => {
  it.each(CHANGES)('%s', async (_name, change) => {
    const deadlock = new Prisma.PrismaClientKnownRequestError('deadlock detected', {
      code: 'P2034',
      clientVersion: 'test',
    });
    const $transaction = vi.fn().mockRejectedValueOnce(deadlock).mockResolvedValueOnce('done');
    const repository = new ChannelsRepository({ $transaction } as unknown as PrismaService);

    await expect(change(repository)).resolves.toBe('done');
    expect($transaction).toHaveBeenCalledTimes(2);
  });
});

describe('ChannelsRepository.listMembers: a member blocked while the list is read (UL-1106)', () => {
  const row = (userId: string, role: 'ADMIN' | 'MEMBER', deactivatedAt: Date | null) => ({
    userId,
    role,
    user: { name: userId, deactivatedAt },
  });
  const rows = [
    row('admin', 'ADMIN', null),
    row('blocked', 'MEMBER', new Date()),
    row('peer', 'MEMBER', null),
  ];
  const channel = { workspaceId: 'w', projectId: 'p', type: 'PRIVATE', archivedAt: null };
  const tx = {
    $queryRaw: () => Promise.resolve([channel]),
    channelMember: { findMany: () => Promise.resolve(rows) },
    user: { findMany: () => Promise.resolve([]) },
  };
  const repository = new ChannelsRepository({
    $transaction: (run: (client: typeof tx) => unknown) => run(tx),
  } as unknown as PrismaService);

  it.each([
    ['admin', true, [undefined, true, undefined]],
    ['admin', false, [undefined, undefined]],
    ['peer', true, [undefined, undefined]],
    ['peer', false, [undefined, undefined]],
  ])('%s, asked for the blocked: %s', async (as, includeBlocked, marks) => {
    const list = await repository.listMembers('team', 'c', as, includeBlocked);
    expect(list?.members.map((member) => 'blocked' in member || undefined)).toEqual(marks);
  });

  it('does not show the list to a caller blocked meanwhile', async () => {
    await expect(repository.listMembers('team', 'c', 'blocked', true)).resolves.toBeNull();
  });
});
