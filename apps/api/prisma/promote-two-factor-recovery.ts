import { PrismaPg } from '@prisma/adapter-pg';
import { Queue } from 'bullmq';
import { PrismaClient } from '../src/generated/prisma/client.js';
import { queueConnection } from '../src/core/queue/queue-connection.js';
import { QUEUES } from '../src/core/queue/queue-names.js';
import {
  completeRecoveryJobId,
  SWEEP_RECOVERY_JOB,
  type TwoFactorRecoveryJobData,
  type TwoFactorRecoveryJobResult,
} from '../src/modules/auth/two-factor/two-factor-recovery.queue.js';

const emailArg = process.argv[2];
if (!emailArg) {
  throw new Error('Usage: tsx prisma/promote-two-factor-recovery.ts <email>');
}

const databaseUrl = process.env.DATABASE_URL;
const redisUrl = process.env.REDIS_URL;
if (!databaseUrl || !redisUrl) {
  throw new Error('DATABASE_URL and REDIS_URL must be set');
}

async function main(email: string, connectionString: string, redis: string): Promise<void> {
  const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString }) });
  const queue = new Queue<TwoFactorRecoveryJobData, TwoFactorRecoveryJobResult>(
    QUEUES.twoFactorRecovery,
    { connection: queueConnection(redis, 'worker', 'e2e:promote-recovery') },
  );
  try {
    const recovery = await prisma.twoFactorRecovery.findFirstOrThrow({
      where: { status: 'PENDING', user: { email: { equals: email, mode: 'insensitive' } } },
      orderBy: { createdAt: 'desc' },
      select: { id: true },
    });
    await prisma.twoFactorRecovery.update({
      where: { id: recovery.id },
      data: { executeAt: new Date(Date.now() - 1_000) },
    });
    const job = await queue.getJob(completeRecoveryJobId(recovery.id));
    const state = job ? await job.getState() : null;
    if (job && state === 'delayed') {
      await job.promote();
    } else if (!job || state === 'completed' || state === 'failed') {
      await queue.add(SWEEP_RECOVERY_JOB, {});
    }
  } finally {
    await queue.close();
    await prisma.$disconnect();
  }
}

main(emailArg, databaseUrl, redisUrl).catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
