import { Logger, type INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../config/env.js';
import { createHttpMetricsMiddleware } from './http-metrics.middleware.js';
import { MetricsServer } from './metrics.server.js';
import { MetricsService } from './metrics.service.js';

/** Registers HTTP instrumentation and starts the internal metrics listener before the API itself. */
export async function configureMetrics(
  app: INestApplication,
  override?: { port?: number; host?: string },
): Promise<void> {
  const config = app.get<ConfigService<Env, true>>(ConfigService);
  app.use(createHttpMetricsMiddleware(app.get(MetricsService)));

  const server = app.get(MetricsServer);
  const port = override?.port ?? config.get('API_METRICS_PORT', { infer: true });
  const host = override?.host ?? config.get('API_METRICS_HOST', { infer: true });
  await server.listen(port, host);
  Logger.log(`Metrics listening on ${host}:${String(port)}`, 'Bootstrap');
}
