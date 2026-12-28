import { BullModule, getQueueToken } from '@nestjs/bullmq';
import { type DynamicModule, Logger, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { DefaultJobOptions, Queue } from 'bullmq';
import type { Env } from '../config/env.js';
import { InstanceModule } from '../instance/instance.module.js';
import { INSTANCE_ID } from '../instance/instance-id.provider.js';
import type { QueueName } from './queue-names.js';
import { queueConnection, type QueueRole } from './queue-connection.js';
import { disconnectWhenCloseFails } from './queue-shutdown.js';

const DAY_S = 24 * 60 * 60;
/** How long a failed job is kept, whatever the count of its queue. */
export const FAILED_JOB_AGE_S = 14 * DAY_S;

/**
 * Applied to every job unless its `add()` says otherwise. Finished jobs are trimmed so Redis does
 * not grow with them; failed ones stay 14 days for inspection (STACK §10), the newest 1000 of a
 * queue at most (UL-906). BullMQ applies these limits when the next job of the queue finishes with
 * the same status, not on a timer, so an idle queue keeps older or extra jobs until then. Attempts,
 * backoff and priority are per queue and per job: a queue sets its own in its producer.
 */
export const DEFAULT_JOB_OPTIONS: DefaultJobOptions = {
  removeOnComplete: { age: DAY_S, count: 1000 },
  removeOnFail: { age: FAILED_JOB_AGE_S, count: 1000 },
};

/**
 * BullMQ for one process (UL-254). `forRoot` is imported once, by the root module of the process:
 * `AppModule` with `'producer'`, `WorkerModule` with `'worker'`; it sets the Redis connection every
 * queue and worker of that process uses (`queueConnection`). `forFeature` gives a module the
 * queues it enqueues to (`@InjectQueue(name)`).
 *
 * The api never processes: a BullMQ Worker exists only for a `@Processor` class that is a provider
 * of the running app, and processors are providers of `WorkerModule` only (worker.module.spec.ts
 * checks it). A Worker's options (concurrency, `limiter`) go in `@Processor(name, options)`, and a
 * job's priority, delay or deduplication in its `add()`, so those fit in without changing this
 * module.
 */
@Module({})
export class QueueModule {
  static forRoot(role: QueueRole): DynamicModule {
    return {
      module: QueueModule,
      imports: [
        BullModule.forRootAsync({
          imports: [InstanceModule],
          inject: [ConfigService, INSTANCE_ID],
          useFactory: (config: ConfigService<Env, true>, instanceId: string) => ({
            connection: queueConnection(
              config.get('REDIS_URL', { infer: true }),
              role,
              `${role === 'producer' ? 'api' : 'worker'}:${instanceId}:bullmq`,
            ),
            defaultJobOptions: DEFAULT_JOB_OPTIONS,
          }),
        }),
      ],
    };
  }

  static forFeature(...names: QueueName[]): DynamicModule {
    const logger = new Logger('Queue');
    return {
      module: QueueModule,
      imports: [BullModule.registerQueue(...names.map((name) => ({ name })))],
      providers: names.map((name) => ({
        // A Queue re-emits its connection errors as 'error'. Without a listener BullMQ prints them
        // with console.error, outside the JSON logs, on every reconnect attempt. Its close must not
        // fail the app's shutdown when Redis is gone (queue-shutdown.ts).
        provide: `queue-setup:${name}`,
        inject: [getQueueToken(name)],
        useFactory: (queue: Queue) => {
          queue.on('error', (error: Error) => {
            logger.error(`Queue ${name}: ${error.message}`);
          });
          disconnectWhenCloseFails(queue, (error) => {
            const reason = error instanceof Error ? error.message : String(error);
            logger.warn(`Queue ${name}: close failed (${reason}), disconnected instead`);
          });
          return queue;
        },
      })),
      exports: [BullModule],
    };
  }
}
