// A worker process for the UL-255 spec (worker-shutdown.int-spec.ts): the real bootstrap
// (runWorker: shutdown hooks and the deadline) around one slow test processor. Started with
// `node --import ./swc-register.mjs`; the spec passes the settings in the environment:
//   SHUTDOWN_TEST_JOB_MS  how long each job runs
//   SHUTDOWN_TEST_RUN     a label the job returns, so the spec knows which process finished it
import { BullModule, Processor } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import type { Job } from 'bullmq';
import { appConfigModule } from '../../../src/core/config/config.module.js';
import { InstanceModule } from '../../../src/core/instance/instance.module.js';
import { LoggingModule } from '../../../src/core/logging/logging.module.js';
import { PrismaModule } from '../../../src/core/prisma/prisma.module.js';
import { PrismaService } from '../../../src/core/prisma/prisma.service.js';
import { QueueProcessor } from '../../../src/core/queue/queue-processor.js';
import { QueueModule } from '../../../src/core/queue/queue.module.js';
import { runWorker } from '../../../src/worker.bootstrap.js';

export const SHUTDOWN_TEST_QUEUE = 'test.worker-shutdown';

export interface ShutdownTestResult {
  run: string;
}

/**
 * Short lock and stalled-check intervals, so a job abandoned by a stopped process is found
 * stalled within seconds instead of BullMQ's 30 s defaults.
 */
@Processor(SHUTDOWN_TEST_QUEUE, { lockDuration: 2_000, stalledInterval: 1_000 })
class SlowTestProcessor extends QueueProcessor {
  constructor(private readonly prisma: PrismaService) {
    super();
  }

  async process(job: Job): Promise<ShutdownTestResult> {
    this.logger.log(`Started job ${String(job.id)}`);
    await new Promise((resolve) => setTimeout(resolve, Number(process.env.SHUTDOWN_TEST_JOB_MS)));
    // Postgres is still open after the wait: it closes only after the workers (UL-255).
    await this.prisma.$queryRaw`SELECT 1`;
    return { run: process.env.SHUTDOWN_TEST_RUN ?? '' };
  }
}

@Module({
  imports: [
    appConfigModule(),
    InstanceModule,
    LoggingModule,
    PrismaModule,
    QueueModule.forRoot('worker'),
    BullModule.registerQueue({ name: SHUTDOWN_TEST_QUEUE }),
  ],
  providers: [SlowTestProcessor],
})
class ShutdownTestWorkerModule {}

if (process.env.SHUTDOWN_TEST_RUN !== undefined) runWorker(ShutdownTestWorkerModule);
