import { afterEach, describe, expect, it } from 'vitest';
import { listenerUrl, MetricsServer } from './metrics.server.js';
import { MetricsService } from './metrics.service.js';

describe('listenerUrl', () => {
  it.each([
    [{ address: '127.0.0.1', family: 'IPv4', port: 9464 }, 'http://127.0.0.1:9464'],
    [{ address: '0.0.0.0', family: 'IPv4', port: 9464 }, 'http://127.0.0.1:9464'],
    [{ address: '::1', family: 'IPv6', port: 9464 }, 'http://[::1]:9464'],
    [{ address: '::', family: 'IPv6', port: 9464 }, 'http://[::1]:9464'],
    [{ address: 'fd00::12', family: 'IPv6', port: 9464 }, 'http://[fd00::12]:9464'],
  ])('formats %o as %s', (address, url) => {
    expect(listenerUrl(address)).toBe(url);
  });
});

describe('MetricsServer', () => {
  let server: MetricsServer | undefined;

  afterEach(async () => {
    await server?.close();
    server = undefined;
  });

  async function listen() {
    const metricsService = new MetricsService();
    metricsService.collectDefaults();
    const started = new MetricsServer(metricsService);
    server = started;
    await started.listen(0, '127.0.0.1');
    const url = started.url();
    if (!url) throw new Error('Metrics server did not expose its ephemeral URL');
    return { server: started, url };
  }

  it('serves only GET /metrics in the Prometheus text format', async () => {
    const { url } = await listen();

    const response = await fetch(`${url}/metrics`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/plain');
    expect(await response.text()).toContain('# TYPE process_cpu_user_seconds_total counter');
  });

  it('returns 404 for other paths and 405 for other methods on /metrics', async () => {
    const { url } = await listen();

    expect((await fetch(`${url}/metrics/`)).status).toBe(404);
    expect((await fetch(`${url}/other`)).status).toBe(404);
    const post = await fetch(`${url}/metrics`, { method: 'POST' });
    expect(post.status).toBe(405);
    expect(post.headers.get('allow')).toBe('GET');
  });

  it('rejects when the port is taken and can listen again afterwards', async () => {
    const { url } = await listen();
    const port = Number(new URL(url).port);

    const second = new MetricsServer(new MetricsService());
    await expect(second.listen(port, '127.0.0.1')).rejects.toThrow(/EADDRINUSE/);
    expect(second.url()).toBeUndefined();

    try {
      await second.listen(0, '127.0.0.1');
      expect((await fetch(`${second.url() ?? ''}/metrics`)).status).toBe(200);
    } finally {
      await second.close();
    }
  });

  it('closes without requiring an open listener and can close twice', async () => {
    const started = await listen();
    const url = started.url;

    await started.server.close();
    await started.server.close();

    expect(started.server.url()).toBeUndefined();
    await expect(fetch(`${url}/metrics`)).rejects.toThrow();
  });
});
