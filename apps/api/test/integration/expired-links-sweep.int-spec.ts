// UL-811: the hourly sweep of emailed links against real Postgres. A password reset token or a
// sign-in link that expired more than a day ago loses its row, and with it the IP address and user
// agent; a younger one stays, and so does a row another transaction holds, without waiting for it.
import { randomUUID } from 'node:crypto';
import type { Queue } from 'bullmq';
import { expect, it } from 'vitest';
import type { PrismaService } from '../../src/core/prisma/prisma.service.js';
import { ExpiredLinksSweepProcessor } from '../../src/modules/auth/expired-links/expired-links-sweep.processor.js';
import { ExpiredLinksRepository } from '../../src/modules/auth/expired-links/expired-links.repository.js';
import { useStand } from './support/stand.js';
import { LOCK_HOLD_TIMEOUT_MS } from './support/wait.js';

const stand = useStand({ instances: ['test-api-1'], realtime: false });

const HOUR_MS = 60 * 60_000;

const sweep = () =>
  // The queue is only used to register the scheduler at bootstrap, which the test never does.
  new ExpiredLinksSweepProcessor(
    new ExpiredLinksRepository(stand.prisma as unknown as PrismaService),
    {} as Queue,
  ).process();

/** A user with one reset token and one sign-in link that expired `hours` ago (negative: live). */
async function userWithLinks(hours: number): Promise<string> {
  const user = await stand.prisma.user.create({
    data: { name: 'Ada', email: `${randomUUID()}@example.com`, passwordHash: '!' },
  });
  const link = {
    userId: user.id,
    requestIp: '127.0.0.1',
    requestUserAgent: 'sweep-test',
    expiresAt: new Date(Date.now() - hours * HOUR_MS),
  };
  await stand.prisma.passwordResetToken.create({ data: { ...link, tokenHash: randomUUID() } });
  await stand.prisma.signInLink.create({
    data: { ...link, tokenHash: randomUUID(), codeHash: randomUUID() },
  });
  return user.id;
}

async function linksOf(userId: string): Promise<[number, number]> {
  return [
    await stand.prisma.passwordResetToken.count({ where: { userId } }),
    await stand.prisma.signInLink.count({ where: { userId } }),
  ];
}

it('deletes links that expired more than a day ago, keeps the rest and repeats safely', async () => {
  const old = await userWithLinks(25);
  const recent = await userWithLinks(23);
  const live = await userWithLinks(-1);

  expect(await sweep()).toEqual({ outcome: 'swept', passwordResets: 1, signInLinks: 1 });

  expect(await linksOf(old)).toEqual([0, 0]);
  expect(await linksOf(recent)).toEqual([1, 1]);
  expect(await linksOf(live)).toEqual([1, 1]);
  expect(await sweep()).toEqual({ outcome: 'swept', passwordResets: 0, signInLinks: 0 });
});

it('skips a row that a request holds, and takes it the next time', async () => {
  const userId = await userWithLinks(25);
  await stand.prisma.$transaction(
    async (tx) => {
      await tx.$queryRaw`
        SELECT id FROM password_reset_tokens WHERE user_id = ${userId}::uuid FOR UPDATE`;
      expect(await sweep()).toEqual({ outcome: 'swept', passwordResets: 0, signInLinks: 1 });
    },
    { timeout: LOCK_HOLD_TIMEOUT_MS },
  );
  expect(await sweep()).toEqual({ outcome: 'swept', passwordResets: 1, signInLinks: 0 });
});
