import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// The api with the metrics listener off (API_METRICS_ENABLED unset, the default): it binds only
// its public port, so it starts even while another process holds API_METRICS_PORT.
let app: INestApplication;
let apiUrl: string;
let blocker: Server | undefined;
let metricsPort: number;
let started: boolean;
let metricsServerUrl: string | undefined;

async function closeBlocker(): Promise<void> {
  const server = blocker;
  if (!server) return;
  blocker = undefined;
  await new Promise<void>((resolve) => {
    server.close(() => {
      resolve();
    });
    server.closeAllConnections();
  });
}

beforeAll(async () => {
  // Another process on the metrics port: here a foreign server that answers 418 to everything.
  const foreign = createServer((_request, response) => {
    response.writeHead(418).end('foreign');
  });
  blocker = foreign;
  await new Promise<void>((resolve) => {
    foreign.listen(0, '127.0.0.1', resolve);
  });
  metricsPort = (foreign.address() as AddressInfo).port;

  delete process.env.API_METRICS_ENABLED;
  process.env.API_METRICS_PORT = String(metricsPort);
  process.env.API_METRICS_HOST = '127.0.0.1';

  // Imported after the environment is set: ConfigModule validates it when AppModule loads.
  const { AppModule } = await import('../src/app.module.js');
  const { configureApp } = await import('../src/app.setup.js');
  const { configureMetrics } = await import('../src/core/metrics/metrics.setup.js');
  const { MetricsServer } = await import('../src/core/metrics/metrics.server.js');

  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  app = configureApp(moduleRef.createNestApplication({ logger: false }));
  // No override: the port and host come from the environment, as in main.ts.
  started = await configureMetrics(app);
  await app.listen(0, '127.0.0.1');

  apiUrl = await app.getUrl();
  metricsServerUrl = app.get(MetricsServer).url();
});

afterAll(async () => {
  await app.close();
  await closeBlocker();
});

describe('api with the metrics listener off', () => {
  it('starts while another process holds the metrics port and leaves that port alone', async () => {
    expect(started).toBe(false);
    expect(metricsServerUrl).toBeUndefined();
    expect((await fetch(`${apiUrl}/api/health`)).status).toBe(200);

    // The foreign server still owns the port; the api did not take it over.
    const response = await fetch(`http://127.0.0.1:${String(metricsPort)}/metrics`);
    expect(response.status).toBe(418);
    expect(await response.text()).toBe('foreign');
  });

  it('does not serve metrics on the public listener either', async () => {
    for (const path of ['/metrics', '/api/metrics']) {
      expect((await fetch(`${apiUrl}${path}`)).status).toBe(404);
    }
  });

  it('listens on nothing at the metrics port once the other process is gone', async () => {
    await closeBlocker();
    await expect(fetch(`http://127.0.0.1:${String(metricsPort)}/metrics`)).rejects.toThrow();
  });
});
