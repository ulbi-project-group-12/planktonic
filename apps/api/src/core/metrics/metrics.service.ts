import { Injectable } from '@nestjs/common';
import { collectDefaultMetrics, Counter, Gauge, Histogram, Registry } from 'prom-client';

export type HttpMetricLabel = 'method' | 'route' | 'status';

/**
 * Buckets of `message_send_latency_seconds`: a send is a few short queries plus one transaction,
 * so the interesting range is tens of milliseconds, with a tail up to a few seconds when Postgres
 * or the row lock on the channel is slow. A quantile is only as precise as the bucket it falls
 * into, so the boundaries are dense below 250 ms and sparse above.
 */
export const MESSAGE_SEND_LATENCY_BUCKETS = [
  0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.15, 0.25, 0.5, 0.75, 1, 1.5, 2.5, 5,
];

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

  /**
   * Socket.IO connections currently open on this process: up when the handshake admits a socket,
   * down when it disconnects (RealtimeGateway). A gauge, not a counter, because it goes both ways.
   * No labels: Prometheus adds `service` and `instance` from the container's Docker labels
   * (infra/prometheus/prometheus.yml), and a per-user or per-channel label would be unbounded.
   *
   * When an instance dies nothing decrements it: the process is gone, so its last value is never
   * corrected. Prometheus then fails the scrape (`up{instance=...} == 0`) and marks the series
   * stale, so it drops out of the graphs instead of freezing at the old count; the clients
   * reconnect to the surviving instance and its gauge rises. Read a vanished line together with
   * `up`, not as "zero connections".
   */
  readonly wsConnections = new Gauge({
    name: 'ws_connections',
    help: 'Socket.IO connections currently open on this instance',
    registers: [this.registry],
  });

  /**
   * Server-side time of a fresh message send (MessagesService.create): from the service receiving
   * the request (after the body was parsed and the session checked) to the committed insert and
   * the `message:new` emit handed to the Socket.IO adapter. What the server cannot see is not in
   * it: the network both ways, and the delivery to the other clients through Redis. Retries of a
   * stored message and refused sends are not observed: they are not sends. The whole HTTP request
   * is in `http_request_duration_seconds{route="/api/channels/:channelId/messages"}`.
   */
  readonly messageSendLatency = new Histogram({
    name: 'message_send_latency_seconds',
    help: 'Time from receiving a message send to its commit and message:new emit, in seconds',
    buckets: MESSAGE_SEND_LATENCY_BUCKETS,
    registers: [this.registry],
  });

  /**
   * Rounds of the check of ended sessions (RealtimeService.disconnectEndedSessions, one every 15 s
   * on each replica) that got no answer from the database: the query failed or was cut short, or
   * the round was skipped because earlier ones still wait. A socket whose disconnect signal was
   * lost stays open while this keeps growing; a single failed round is made up by the next one.
   */
  readonly sessionCheckFailures = new Counter({
    name: 'realtime_session_check_failures_total',
    help: 'Checks of the open sockets for ended sessions that got no answer',
    registers: [this.registry],
  });

  /** Message searches ended by their time limit and answered `422 search.timeout` (UL-907). */
  readonly searchTimeouts = new Counter({
    name: 'search_timeouts_total',
    help: 'Message searches that did not finish within their time limit',
    registers: [this.registry],
  });

  /** AI jobs put back to wait by the provider gate (UL-539), by gate key and reason. */
  readonly aiGateDelayed = new Counter<'key' | 'reason'>({
    name: 'ai_gate_delayed_total',
    help: 'AI jobs delayed by the provider gate',
    labelNames: ['key', 'reason'],
    registers: [this.registry],
  });

  /** AI requests found without a live job (UL-847), by what the sweep did with them. */
  readonly aiRequestsSwept = new Counter<'outcome'>({
    name: 'ai_requests_swept_total',
    help: 'AI requests whose job was lost, by outcome of the repair',
    labelNames: ['outcome'],
    registers: [this.registry],
  });

  /** Rows the hourly retention sweep deleted (UL-910), by table. */
  readonly retentionDeleted = new Counter<'table'>({
    name: 'retention_deleted_total',
    help: 'Old rows deleted by the retention sweep, by table',
    labelNames: ['table'],
    registers: [this.registry],
  });

  /** What the worker decided about a push to one person (UL-724): send, delay or skip, and why. */
  readonly pushDecisions = new Counter<'decision' | 'reason'>({
    name: 'push_decisions_total',
    help: 'Decisions about a phone notification, per person, by reason',
    labelNames: ['decision', 'reason'],
    registers: [this.registry],
  });

  /** From storing an AI request to its first start. */
  readonly aiQueueWait = new Histogram<'key'>({
    name: 'ai_queue_wait_seconds',
    help: 'Time an AI request waited in the queue before its first start, in seconds',
    labelNames: ['key'],
    buckets: [0.1, 0.5, 1, 2.5, 5, 10, 30, 60, 120, 300, 600, 1800, 3600, 14_400, 86_400],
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
