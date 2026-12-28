import { getQueueToken } from '@nestjs/bullmq';
import type { ModuleRef } from '@nestjs/core';
import { describe, expect, it, vi } from 'vitest';
import { QUEUES } from '../queue/queue-names.js';
import { OUTBOX_EVENTS } from './outbox-events.js';
import { OUTBOX_RELAY_BATCH, OutboxRelayService } from './outbox-relay.service.js';
import type { OutboxRepository, OutboxRow } from './outbox.repository.js';

function setup(batches: OutboxRow[][]) {
  const addBulk = vi.fn<(jobs: unknown[]) => Promise<unknown[]>>(() => Promise.resolve([]));
  const get = vi.fn(() => ({ addBulk }));
  const relayBatch = vi.fn(
    async (
      _types: readonly string[],
      _limit: number,
      enqueue: (rows: OutboxRow[]) => Promise<void>,
    ) => {
      const rows = batches.shift() ?? [];
      if (rows.length > 0) await enqueue(rows);
      return rows.length;
    },
  );
  const service = new OutboxRelayService(
    { relayBatch } as unknown as OutboxRepository,
    { get } as unknown as ModuleRef,
  );
  return { addBulk, get, relayBatch, service };
}

const row = (id: string): OutboxRow => ({
  id,
  type: 'debug.ping',
  payload: { requestedBy: 'api-1', requestedAt: '2026-12-10T10:00:00.000Z' },
});

describe('OutboxRelayService.relay', () => {
  it('adds the rows of a batch to their queue in one call, with jobId = outbox id', async () => {
    const { addBulk, get, relayBatch, service } = setup([[row('a'), row('b')]]);

    await expect(service.relay()).resolves.toBe(2);

    expect(relayBatch).toHaveBeenCalledWith(
      Object.keys(OUTBOX_EVENTS),
      OUTBOX_RELAY_BATCH,
      expect.any(Function),
    );
    expect(get).toHaveBeenCalledWith(getQueueToken(QUEUES.debugPing), { strict: false });
    expect(addBulk).toHaveBeenCalledExactlyOnceWith([
      { name: 'ping', data: row('a').payload, opts: { jobId: 'a' } },
      { name: 'ping', data: row('b').payload, opts: { jobId: 'b' } },
    ]);
  });

  it("adds with the route's options, and the outbox id still wins as jobId", async () => {
    const fileRow: OutboxRow = {
      id: 'f',
      type: 'file.uploaded',
      payload: { fileId: '00000000-0000-7000-8000-00000000000f' },
    };
    const { addBulk, get, service } = setup([[fileRow]]);

    await service.relay();

    expect(get).toHaveBeenCalledWith(getQueueToken(QUEUES.filesProcess), { strict: false });
    expect(addBulk).toHaveBeenCalledExactlyOnceWith([
      {
        name: 'preview',
        data: fileRow.payload,
        opts: { attempts: 3, backoff: { type: 'exponential', delay: 5_000 }, jobId: 'f' },
      },
    ]);
  });

  it("adds with the route's deduplication, or without it when the payload does not parse", async () => {
    const channelId = '0193a4f2-7c1d-7b3e-8f00-123456789abc';
    const change = (id: string, payload: unknown): OutboxRow => ({
      id,
      type: 'ai.index.windows',
      payload,
    });
    const { addBulk, service } = setup([
      [change('a', { channelId, seq: '12' }), change('b', { channelId, seq: 'twelve' })],
    ]);

    await expect(service.relay()).resolves.toBe(2);

    const { options } = OUTBOX_EVENTS['ai.index.windows'];
    expect(options).toMatchObject({ delay: 30_000 });
    expect(addBulk).toHaveBeenCalledExactlyOnceWith([
      {
        name: 'reindex-windows',
        data: { channelId, seq: '12' },
        opts: {
          ...options,
          deduplication: { id: `ai-windows:${channelId}:11`, keepLastIfActive: true },
          jobId: 'a',
        },
      },
      {
        name: 'reindex-windows',
        data: { channelId, seq: 'twelve' },
        opts: { ...options, jobId: 'b' },
      },
    ]);
  });

  it('runs another batch while a full one came back, and stops at a short one', async () => {
    const full = Array.from({ length: OUTBOX_RELAY_BATCH }, (_, i) => row(`r${String(i)}`));
    const { relayBatch, service } = setup([full, [row('last')]]);

    await expect(service.relay()).resolves.toBe(OUTBOX_RELAY_BATCH + 1);
    expect(relayBatch).toHaveBeenCalledTimes(2);
  });

  it('does nothing when no row waits', async () => {
    const { addBulk, relayBatch, service } = setup([]);
    await expect(service.relay()).resolves.toBe(0);
    expect(relayBatch).toHaveBeenCalledOnce();
    expect(addBulk).not.toHaveBeenCalled();
  });

  it('lets a failed add fail the batch, so its rows stay unprocessed for the next run', async () => {
    const { addBulk, service } = setup([[row('a')]]);
    addBulk.mockRejectedValueOnce(new Error('Redis down'));
    await expect(service.relay()).rejects.toThrow('Redis down');
  });
});
