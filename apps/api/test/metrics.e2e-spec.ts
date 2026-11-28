import { type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../src/app.module.js';
import { configureApp } from '../src/app.setup.js';
import { MetricsServer } from '../src/core/metrics/metrics.server.js';
import { configureMetrics } from '../src/core/metrics/metrics.setup.js';

// Hoisted above the imports: ConfigModule validates the environment when AppModule is imported.
vi.hoisted(() => {
  process.env.API_METRICS_ENABLED = 'true';
});

let app: INestApplication;
let apiUrl: string;
let metricsUrl: string;

function metricCount(labels: { method: string; route: string; status: string }): RegExp {
  const escapedRoute = labels.route.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(
    `http_request_duration_seconds_count\\{[^}]*method="${labels.method}"[^}]*route="${escapedRoute}"[^}]*status="${labels.status}"[^}]*\\} 1`,
  );
}

beforeAll(async () => {
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  app = configureApp(moduleRef.createNestApplication({ logger: false }));
  expect(await configureMetrics(app, { port: 0, host: '127.0.0.1' })).toBe(true);
  await app.listen(0, '127.0.0.1');

  apiUrl = await app.getUrl();
  const url = app.get(MetricsServer).url();
  if (!url) throw new Error('Metrics server did not expose its ephemeral URL');
  metricsUrl = url;
});

afterAll(async () => {
  await app.close();
});

describe('api Prometheus metrics', () => {
  it('exposes request durations with route templates on the separate listener only', async () => {
    const slug = 'some-concrete-slug';
    expect((await fetch(`${apiUrl}/api/health`)).status).toBe(200);
    expect((await fetch(`${apiUrl}/api/workspaces/${slug}`)).status).toBe(401);
    expect((await fetch(`${apiUrl}/api/not-found`)).status).toBe(404);

    const response = await fetch(`${metricsUrl}/metrics`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/plain');
    const metrics = await response.text();

    expect(metrics).toMatch(
      metricCount({
        method: 'GET',
        route: '/api/health',
        status: '200',
      }),
    );
    expect(metrics).toMatch(
      metricCount({
        method: 'GET',
        route: '/api/workspaces/:slug',
        status: '401',
      }),
    );
    expect(metrics).toMatch(
      metricCount({
        method: 'GET',
        route: 'unmatched',
        status: '404',
      }),
    );
    expect(metrics).not.toContain(slug);
    expect(metrics).toContain('process_cpu_user_seconds_total');
  });

  it('does not expose the metrics endpoint on the public Nest listener', async () => {
    for (const path of ['/metrics', '/api/metrics']) {
      const response = await fetch(`${apiUrl}${path}`);
      expect(response.status).toBe(404);
      expect(await response.text()).not.toContain('http_request_duration_seconds');
    }
  });
});
