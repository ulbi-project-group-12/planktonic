import { Logger, type INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../config/env.js';
import { createHttpMetricsMiddleware } from './http-metrics.middleware.js';
import { MetricsServer } from './metrics.server.js';
import { MetricsService } from './metrics.service.js';

/**
 * Registers HTTP instrumentation and starts the internal metrics listener before the API itself.
 * With `API_METRICS_ENABLED` off it does nothing: no listener, no request timing, no default
 * metrics. Returns whether metrics were started.
 */
export async function configureMetrics(
  app: INestApplication,
  override?: { port?: number; host?: string },
): Promise<boolean> {
  const config = app.get<ConfigService<Env, true>>(ConfigService);
  if (!config.get('API_METRICS_ENABLED', { infer: true })) {
    Logger.log('Metrics listener is off (API_METRICS_ENABLED is not true)', 'Bootstrap');
    return false;
  }

  const metricsService = app.get(MetricsService);
  metricsService.collectDefaults();
  app.use(createHttpMetricsMiddleware(metricsService));

  const server = app.get(MetricsServer);
  const port = override?.port ?? config.get('API_METRICS_PORT', { infer: true });
  const host = override?.host ?? config.get('API_METRICS_HOST', { infer: true });
  await server.listen(port, host);
  Logger.log(`Metrics listening on ${host}:${String(port)}`, 'Bootstrap');
  return true;
}
