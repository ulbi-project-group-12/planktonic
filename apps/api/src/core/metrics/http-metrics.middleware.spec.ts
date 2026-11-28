import { describe, expect, it, vi } from 'vitest';
import {
  createHttpMetricsMiddleware,
  methodLabel,
  routeLabel,
  UNMATCHED_ROUTE,
} from './http-metrics.middleware.js';
import { MetricsService } from './metrics.service.js';

describe('methodLabel', () => {
  it.each(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'])(
    'keeps the standard method %s',
    (method) => {
      expect(methodLabel({ method })).toBe(method);
    },
  );

  it.each(['QUERY', 'PROPFIND', 'anything-a-client-invents'])('bounds %s to other', (method) => {
    expect(methodLabel({ method })).toBe('other');
  });
});

describe('routeLabel', () => {
  it('keeps the routed template', () => {
    expect(routeLabel({ route: { path: '/api/workspaces/:slug' } })).toBe('/api/workspaces/:slug');
  });

  const unmatchedCases = [
    [{}, 'missing route'],
    [{ route: { path: '*path' } }, 'wildcard fallback'],
    [{ route: { path: '' } }, 'empty route'],
    [{ route: { path: ['/a', '/b'] } }, 'route array'],
    [{ route: { path: /a/ } }, 'regexp route'],
  ] as const;
  for (const [request, description] of unmatchedCases) {
    it(`uses unmatched for ${description}`, () => {
      expect(routeLabel(request)).toBe(UNMATCHED_ROUTE);
    });
  }
});

describe('createHttpMetricsMiddleware', () => {
  function responseWithFinish() {
    let finish: (() => void) | undefined;
    const response = {
      statusCode: 201,
      on(event: string, listener: () => void) {
        if (event === 'finish') finish = listener;
      },
      finish() {
        finish?.();
      },
    };
    return response;
  }

  it('observes method, route template and status on response finish', async () => {
    const metricsService = new MetricsService();
    const middleware = createHttpMetricsMiddleware(metricsService);
    const response = responseWithFinish();
    const next = vi.fn();

    middleware({ method: 'POST', route: { path: '/api/channels/:id/messages' } }, response, next);
    response.finish();

    expect(next).toHaveBeenCalledOnce();
    const metrics = await metricsService.metrics();
    expect(metrics).toMatch(
      /http_request_duration_seconds_count\{[^}]*method="POST"[^}]*route="\/api\/channels\/:id\/messages"[^}]*status="201"[^}]*\} 1/,
    );
  });

  it('does not put concrete unmatched URLs into labels', async () => {
    const metricsService = new MetricsService();
    const middleware = createHttpMetricsMiddleware(metricsService);
    const response = responseWithFinish();
    response.statusCode = 404;

    middleware(
      {
        method: 'GET',
        originalUrl: '/api/users/019a8f00-0000-7000-8000-000000000004',
        route: { path: '*path' },
      },
      response,
      vi.fn(),
    );
    response.finish();

    const metrics = await metricsService.metrics();
    expect(metrics).toContain(`route="${UNMATCHED_ROUTE}"`);
    expect(metrics).not.toContain('019a8f00-0000-7000-8000-000000000004');
  });

  it('skips the Socket.IO transport', async () => {
    const metricsService = new MetricsService();
    const middleware = createHttpMetricsMiddleware(metricsService);
    const response = responseWithFinish();
    const next = vi.fn();

    middleware({ method: 'GET', originalUrl: '/socket.io/?EIO=4' }, response, next);
    response.finish();

    expect(next).toHaveBeenCalledOnce();
    expect(await metricsService.metrics()).not.toContain('http_request_duration_seconds_count');
  });
});
