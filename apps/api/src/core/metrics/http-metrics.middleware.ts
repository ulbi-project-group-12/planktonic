import type { MetricsService } from './metrics.service.js';

export const UNMATCHED_ROUTE = 'unmatched';

const HTTP_METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);

interface MetricsRequest {
  method?: string;
  originalUrl?: string;
  route?: { path?: unknown };
}

interface MetricsResponse {
  statusCode: number;
  on(event: string, listener: () => void): unknown;
}

type NextFunction = () => void;

/** Method label bounded to standard methods: clients can otherwise mint arbitrary method tokens. */
export function methodLabel(request: MetricsRequest): string {
  const method = request.method?.toUpperCase();
  return method && HTTP_METHODS.has(method) ? method : 'other';
}

/** Route label bounded to templates declared by controllers; never a concrete request URL. */
export function routeLabel(request: MetricsRequest): string {
  const path = request.route?.path;
  if (typeof path === 'string' && path.length > 0 && path !== '*path') return path;
  return UNMATCHED_ROUTE;
}

/** Express middleware: measures every response and keeps label cardinality bounded. */
export function createHttpMetricsMiddleware(metricsService: MetricsService) {
  return (request: MetricsRequest, response: MetricsResponse, next: NextFunction): void => {
    if (
      request.originalUrl === '/socket.io' ||
      request.originalUrl?.startsWith('/socket.io/') ||
      request.originalUrl?.startsWith('/socket.io?')
    ) {
      next();
      return;
    }

    const endTimer = metricsService.httpRequestDuration.startTimer({
      method: methodLabel(request),
    });
    response.on('finish', () => {
      endTimer({
        route: routeLabel(request),
        status: String(response.statusCode),
      });
    });
    next();
  };
}
