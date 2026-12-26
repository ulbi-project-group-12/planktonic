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
