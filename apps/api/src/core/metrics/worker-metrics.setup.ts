import { type INestApplicationContext, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../config/env.js';
import { MetricsServer } from './metrics.server.js';
import { MetricsService } from './metrics.service.js';

/**
 * Starts the worker's internal metrics listener (UL-258): the same `/metrics` listener as the
 * api's, on WORKER_METRICS_PORT, switched by API_METRICS_ENABLED and bound to API_METRICS_HOST.
 * It serves the default Node.js metrics and `bullmq_queue_jobs` (QueueMetrics). Off: nothing.
 * Returns whether it started.
 */
export async function startWorkerMetrics(
  app: INestApplicationContext,
  override?: { port?: number; host?: string },
): Promise<boolean> {
  const config = app.get<ConfigService<Env, true>>(ConfigService);
  if (!config.get('API_METRICS_ENABLED', { infer: true })) {
    Logger.log('Metrics listener is off (API_METRICS_ENABLED is not true)', 'Bootstrap');
    return false;
  }

  app.get(MetricsService).collectDefaults();
  const port = override?.port ?? config.get('WORKER_METRICS_PORT', { infer: true });
  const host = override?.host ?? config.get('API_METRICS_HOST', { infer: true });
  await app.get(MetricsServer).listen(port, host);
  Logger.log(`Metrics listening on ${host}:${String(port)}`, 'Bootstrap');
  return true;
}
