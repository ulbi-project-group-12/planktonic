// UL-174: `ws_connections` and `message_send_latency_seconds` on two app instances of the stand.
// Each app has its own MetricsService registry, as each api container does in production, where
// Prometheus tells them apart by the `instance` label it adds (infra/prometheus/prometheus.yml).
// Run with `pnpm test:integration`.
import type { INestApplication } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import { MetricsService } from '../../src/core/metrics/metrics.service.js';
import { createChannel, postMessage } from './support/http.js';
import { NO_RATE_LIMITS, useStand } from './support/stand.js';

const stand = useStand({ instances: ['test-api-1', 'test-api-2'], rateLimits: NO_RATE_LIMITS });
const { apps } = stand;

async function openConnections(app: INestApplication): Promise<number> {
  const { values } = await app.get(MetricsService).wsConnections.get();
  return values[0]?.value ?? 0;
}

async function observedSends(app: INestApplication): Promise<number> {
  const { values } = await app.get(MetricsService).messageSendLatency.get();
  return (
    values.find((value) => value.metricName === 'message_send_latency_seconds_count')?.value ?? 0
  );
}

describe('realtime metrics', () => {
  it('counts open sockets per instance and drops them on disconnect', async () => {
    const [first, second] = [apps[0]!, apps[1]!];
    // The apps live for the whole file: compare with what the earlier tests left.
    const before = [await openConnections(first), await openConnections(second)];

    const a = await stand.connect(first, 'A');
    const b = await stand.connect(first, 'B');
    const c = await stand.connect(second, 'C');
    // `connect` resolves on the client's CONNECT; the server counted the socket before sending it.
    await vi.waitFor(
      async () => {
        expect(await openConnections(first)).toBe(before[0]! + 2);
        expect(await openConnections(second)).toBe(before[1]! + 1);
      },
      { timeout: 5_000 },
    );

    stand.disconnect(a);
    stand.disconnect(c);
    await vi.waitFor(
      async () => {
        expect(await openConnections(first)).toBe(before[0]! + 1);
        expect(await openConnections(second)).toBe(before[1]!);
      },
      { timeout: 5_000 },
    );

    stand.disconnect(b);
    await vi.waitFor(
      async () => {
        expect(await openConnections(first)).toBe(before[0]!);
      },
      { timeout: 5_000 },
    );
  });

  it('does not count a refused handshake', async () => {
    const before = await openConnections(apps[0]!);
    await stand.refused(apps[0]!, 'no-token', { token: null });
    expect(await openConnections(apps[0]!)).toBe(before);
  });

  it('observes the send latency on the instance that took the send, once per new message', async () => {
    const [first, second] = [apps[0]!, apps[1]!];
    const channelId = await createChannel(stand.prisma);
    const before = [await observedSends(first), await observedSends(second)];

    const clientMsgId = '019a8f00-0000-7000-8000-0000000000aa';
    expect((await postMessage(first, channelId, 'timed', clientMsgId)).status).toBe(201);
    // A retry of the same key returns the stored message and is not a send.
    expect((await postMessage(first, channelId, 'timed', clientMsgId)).status).toBe(201);

    expect(await observedSends(first)).toBe(before[0]! + 1);
    expect(await observedSends(second)).toBe(before[1]!);
    const text = await first.get(MetricsService).metrics();
    expect(text).toContain('# TYPE message_send_latency_seconds histogram');
    expect(text).toMatch(/message_send_latency_seconds_bucket\{le="0\.05"\} \d+/);
  });
});
