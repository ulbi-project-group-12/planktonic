import { Injectable } from '@nestjs/common';
import { collectDefaultMetrics, Histogram, Registry } from 'prom-client';

export type HttpMetricLabel = 'method' | 'route' | 'status';

/** Prometheus registry and metric definitions for one api process. Isolated for parallel tests. */
@Injectable()
export class MetricsService {
  readonly registry = new Registry();

  readonly httpRequestDuration = new Histogram<HttpMetricLabel>({
    name: 'http_request_duration_seconds',
    help: 'HTTP request duration in seconds',
    labelNames: ['method', 'route', 'status'],
    registers: [this.registry],
  });

  private collectingDefaults = false;

  /**
   * Starts the default Node.js metrics (event loop delay, GC, memory). Not in the constructor:
   * with the metrics listener off nobody reads them, so nothing is collected.
   */
  collectDefaults(): void {
    if (this.collectingDefaults) return;
    this.collectingDefaults = true;
    collectDefaultMetrics({ register: this.registry });
  }

  metrics(): Promise<string> {
    return this.registry.metrics();
  }
}
