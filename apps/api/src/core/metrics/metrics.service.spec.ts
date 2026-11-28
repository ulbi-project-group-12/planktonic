import { describe, expect, it } from 'vitest';
import { MetricsService } from './metrics.service.js';

describe('MetricsService', () => {
  it('uses an isolated registry and registers the HTTP duration histogram', async () => {
    const first = new MetricsService();
    const second = new MetricsService();
    first.collectDefaults();
    first.collectDefaults(); // a second call must not register the default metrics twice

    first.httpRequestDuration.observe({ method: 'GET', route: '/api/health', status: '200' }, 0.01);

    const firstMetrics = await first.metrics();
    expect(firstMetrics).toContain('# TYPE http_request_duration_seconds histogram');
    expect(firstMetrics).toContain('http_request_duration_seconds_count');
    expect(firstMetrics).toContain('process_cpu_user_seconds_total');

    const secondMetrics = await second.metrics();
    expect(secondMetrics).not.toContain('http_request_duration_seconds_count');
    // Default metrics start only on request: the api skips them while the listener is off.
    expect(secondMetrics).not.toContain('process_cpu_user_seconds_total');
  });
});
