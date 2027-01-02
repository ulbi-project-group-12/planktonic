// UL-1024: whether an event of a repository may be handled now. Real rows are in
// test/integration/github-reinstall.int-spec.ts.
import { describe, expect, it, vi } from 'vitest';
import type { PrismaService } from '../../core/prisma/prisma.service.js';
import { GithubDeliveryRepository } from './github-delivery.repository.js';

const at = (minute: number) => new Date(Date.UTC(2027, 0, 2, 12, minute));

describe('GithubDeliveryRepository.installationGate', () => {
  it.each([
    ['open', 'nothing is known of the installation', null, null],
    ['open', 'it is active', null, { suspendedAt: null }],
    ['suspended', 'the event is from after the suspension', null, { suspendedAt: at(4) }],
    ['open', 'the event is from before the suspension', null, { suspendedAt: at(6) }],
    ['wait', 'an event that created or resumed it waits', { deliveryId: 'x' }, null],
    ['wait', 'it is resumed, and not stored yet', { deliveryId: 'x' }, { suspendedAt: at(4) }],
  ])('is %s when %s', async (gate, _label, pending, installation) => {
    const findFirst = vi.fn(() => Promise.resolve(pending));
    const repository = new GithubDeliveryRepository({
      githubDelivery: {
        findFirst,
        findUniqueOrThrow: () => Promise.resolve({ receivedAt: at(5) }),
      },
      githubInstallation: { findUnique: () => Promise.resolve(installation) },
    } as unknown as PrismaService);
    await expect(repository.installationGate('delivery', 1n)).resolves.toBe(gate);
    expect(findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          status: 'PENDING',
          event: 'installation',
          action: { in: ['created', 'unsuspend'] },
          installationId: 1n,
        },
      }),
    );
  });
});
