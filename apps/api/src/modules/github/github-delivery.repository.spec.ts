// UL-1024: whether the installation of an event is still to be created or resumed. Real rows are in
// test/integration/github-reinstall.int-spec.ts.
import { describe, expect, it, vi } from 'vitest';
import type { PrismaService } from '../../core/prisma/prisma.service.js';
import { GithubDeliveryRepository } from './github-delivery.repository.js';

describe('GithubDeliveryRepository.isInstallationPending', () => {
  it.each([
    [false, null],
    [true, { deliveryId: 'x' }],
  ])('is %s for %o', async (expected, pending) => {
    const findFirst = vi.fn(() => Promise.resolve(pending));
    const repository = new GithubDeliveryRepository({
      githubDelivery: { findFirst },
    } as unknown as PrismaService);
    await expect(repository.isInstallationPending(1n)).resolves.toBe(expected);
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
