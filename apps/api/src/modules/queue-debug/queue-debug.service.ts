import { InjectQueue } from '@nestjs/bullmq';
import { Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Queue } from 'bullmq';
import type { Env } from '../../core/config/env.js';
import { INSTANCE_ID } from '../../core/instance/instance-id.provider.js';
import { QUEUES } from '../../core/queue/queue-names.js';

/** The job the api enqueues: who asked and when. */
export interface DebugPingJob {
  requestedBy: string;
  requestedAt: string;
}

/** What the worker returns: the instance that processed the job. */
export interface DebugPingResult {
  processedBy: string;
}

/** The 202 body of `POST /api/debug/queue/ping`. */
export interface DebugPingQueued {
  jobId: string;
  requestedBy: string;
}

export const DEBUG_PING_JOB = 'ping';

/**
 * Producer side of the diagnostic queue (UL-254). On only while QUEUE_DEBUG is true or under
 * NODE_ENV=test, like REALTIME_DEBUG: a deployment leaves it off and the route answers 404.
 */
@Injectable()
export class QueueDebugService {
  readonly enabled: boolean;

  constructor(
    @InjectQueue(QUEUES.debugPing) private readonly queue: Queue<DebugPingJob, DebugPingResult>,
    @Inject(INSTANCE_ID) private readonly instanceId: string,
    config: ConfigService<Env, true>,
  ) {
    this.enabled =
      config.get('NODE_ENV', { infer: true }) === 'test' ||
      config.get('QUEUE_DEBUG', { infer: true });
  }

  /** Enqueues one ping; null while debug is off. Rejects at once if Redis is unreachable. */
  async enqueuePing(): Promise<DebugPingQueued | null> {
    if (!this.enabled) return null;
    const job = await this.queue.add(DEBUG_PING_JOB, {
      requestedBy: this.instanceId,
      requestedAt: new Date().toISOString(),
    });
    if (job.id === undefined) throw new Error('BullMQ returned a job without an id');
    return { jobId: job.id, requestedBy: this.instanceId };
  }
}
