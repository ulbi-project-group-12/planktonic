import type { INestApplicationContext } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { afterEach, describe, expect, it } from 'vitest';
import { MetricsServer } from './metrics.server.js';
import { MetricsService } from './metrics.service.js';
import { startWorkerMetrics } from './worker-metrics.setup.js';

const servers: MetricsServer[] = [];

function context(env: Record<string, unknown>) {
  const service = new MetricsService();
  const server = new MetricsServer(service);
  servers.push(server);
  const config = new ConfigService(env);
  const app = {
    get: (token: unknown) =>
      token === ConfigService ? config : token === MetricsServer ? server : service,
  } as unknown as INestApplicationContext;
  return { app, server, service };
}

afterEach(async () => {
  for (const server of servers.splice(0)) await server.close();
});

describe('startWorkerMetrics', () => {
  it('starts nothing while API_METRICS_ENABLED is off', async () => {
    const { app, server } = context({ API_METRICS_ENABLED: false });
    await expect(startWorkerMetrics(app)).resolves.toBe(false);
    expect(server.url()).toBeUndefined();
  });

  it('serves /metrics with the default Node.js metrics when on', async () => {
    const { app, server } = context({
      API_METRICS_ENABLED: true,
      WORKER_METRICS_PORT: 9465,
      API_METRICS_HOST: '127.0.0.1',
    });
    await expect(startWorkerMetrics(app, { port: 0 })).resolves.toBe(true);

    const response = await fetch(`${server.url()!}/metrics`);
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('process_cpu_user_seconds_total');
  });
});
