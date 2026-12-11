import { getQueueToken } from '@nestjs/bullmq';
import { Injectable, Logger } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import type { Queue } from 'bullmq';
import { Gauge } from 'prom-client';
import { MetricsService } from '../metrics/metrics.service.js';
import { QUEUES, type QueueName } from './queue-names.js';

/** The job states the gauge reports (STACK §13). */
export const QUEUE_JOB_STATES = ['waiting', 'active', 'failed', 'delayed'] as const;

/** How long one scrape may wait for Redis before it reports no queue series. */
export const QUEUE_METRICS_TIMEOUT_MS = 3_000;

/**
 * `bullmq_queue_jobs{queue, state}` (UL-258, STACK §13): how many jobs of every queue are in each
 * state, read from Redis on every scrape. Registered in the worker only: the counts are the
 * queue's, not the process's, so two api replicas reporting them would count every job twice.
 *
 * BullMQ's own `exportPrometheusMetrics()` names it `bullmq_job_count`; this keeps the name the
 * architecture uses and goes through the registry the listener already serves.
 *
 * If Redis does not answer within QUEUE_METRICS_TIMEOUT_MS, the scrape carries no queue series at
 * all rather than the last counts: a gap in the graph, not a flat line that looks healthy.
 */
@Injectable()
export class QueueMetrics {
  private readonly logger = new Logger(QueueMetrics.name);

  constructor(metrics: MetricsService, moduleRef: ModuleRef) {
    // Looked up on every scrape, not here: while Nest is still building the module the queue
    // providers may not exist yet, and `get` hands back null for them.
    const queues = (): { name: QueueName; queue: Queue }[] =>
      Object.values(QUEUES).map((name) => ({
        name,
        queue: moduleRef.get<Queue>(getQueueToken(name), { strict: false }),
      }));
    const logger = this.logger;

    new Gauge({
      name: 'bullmq_queue_jobs',
      help: 'BullMQ jobs per queue and state (waiting, active, failed, delayed)',
      labelNames: ['queue', 'state'],
      registers: [metrics.registry],
      async collect() {
        this.reset();
        let timer: NodeJS.Timeout | undefined;
        try {
          const current = queues();
          const counts = await Promise.race([
            Promise.all(current.map(({ queue }) => queue.getJobCounts(...QUEUE_JOB_STATES))),
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => {
                reject(new Error(`Redis did not answer in ${String(QUEUE_METRICS_TIMEOUT_MS)} ms`));
              }, QUEUE_METRICS_TIMEOUT_MS);
            }),
          ]);
          current.forEach(({ name }, index) => {
            setCounts(this, name, counts[index] ?? {});
          });
        } catch (error) {
          logger.warn(
            `Queue metrics skipped: ${error instanceof Error ? error.message : String(error)}`,
          );
        } finally {
          clearTimeout(timer);
        }
      },
    });
  }
}

function setCounts(
  gauge: Gauge<'queue' | 'state'>,
  queue: QueueName,
  counts: Record<string, number>,
): void {
  for (const state of QUEUE_JOB_STATES) gauge.set({ queue, state }, counts[state] ?? 0);
}
