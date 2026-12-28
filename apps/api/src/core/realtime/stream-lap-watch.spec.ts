import { Logger } from '@nestjs/common';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MetricsService } from '../metrics/metrics.service.js';
import { STREAM_MAX_LEN, STREAM_NAME, STREAM_READ_COUNT } from './redis-streams.adapter.js';
import {
  LAP_DROP_MAX_PAUSE_MS,
  LAP_DROP_PAUSE_MS,
  StreamLapWatch,
  type StreamReader,
} from './stream-lap-watch.js';

const OFFSET = '1700000000000-7';
const LIVE = [{ id: OFFSET, message: {} }];

function batch(length: number) {
  const messages = Array.from({ length }, (_, i) => ({ id: `1800000000000-${String(i)}` }));
  return [{ name: STREAM_NAME, messages }];
}

function setUp() {
  const xRead = vi.fn();
  const xRevRange = vi.fn();
  const client = { xRead, xRevRange } as unknown as StreamReader;
  const metrics = new MetricsService();
  const watch = new StreamLapWatch(metrics);
  vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
  // Every call notes the moment of the lap; `dropped` lists the notes whose sockets were closed.
  let laps = 0;
  const dropped: number[] = [];
  watch.onLapped(() => {
    const lap = ++laps;
    return () => dropped.push(lap);
  });
  watch.watch(client);

  const read = async (from: string, length: number) => {
    xRead.mockResolvedValueOnce(batch(length));
    const reply = await client.xRead([{ key: STREAM_NAME, id: from }], {
      COUNT: STREAM_READ_COUNT,
      BLOCK: 2_000,
    });
    await vi.advanceTimersByTimeAsync(0);
    return reply;
  };
  /** A full batch from an offset that Redis has trimmed. */
  const lap = () => {
    xRevRange.mockResolvedValueOnce([]);
    return read(OFFSET, STREAM_READ_COUNT);
  };
  const counted = async () =>
    (await metrics.registry.getSingleMetric('realtime_stream_lapped_total')!.get()).values[0]
      ?.value;
  return { client, xRead, xRevRange, watch, dropped, read, lap, counted };
}

describe('StreamLapWatch', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('relies on a stream that holds more than one batch', () => {
    expect(STREAM_MAX_LEN).toBeGreaterThanOrEqual(2 * STREAM_READ_COUNT);
  });

  it('closes the sockets when the offset of a full batch is trimmed', async () => {
    const { lap, dropped, counted, xRevRange } = setUp();

    await lap();

    expect(xRevRange).toHaveBeenCalledExactlyOnceWith(STREAM_NAME, OFFSET, '-', { COUNT: 1 });
    expect(dropped).toEqual([1]);
    expect(await counted()).toBe(1);
  });

  it('leaves the sockets alone when a burst fits the stream', async () => {
    const { read, xRevRange, dropped, counted } = setUp();
    xRevRange.mockResolvedValueOnce(LIVE);

    await read(OFFSET, STREAM_READ_COUNT);

    expect(xRevRange).toHaveBeenCalledOnce();
    expect(dropped).toEqual([]);
    expect(await counted()).toBe(0);
  });

  it('asks Redis nothing for a short batch, an empty read or a reader without an offset', async () => {
    const { client, read, xRead, xRevRange } = setUp();

    await read(OFFSET, STREAM_READ_COUNT - 1);
    await read('$', STREAM_READ_COUNT);
    xRead.mockResolvedValueOnce(null);
    expect(await client.xRead([{ key: STREAM_NAME, id: OFFSET }])).toBeNull();

    expect(xRevRange).not.toHaveBeenCalled();
  });

  it('hands the reply over untouched, without waiting for the check', async () => {
    const { client, xRead, xRevRange } = setUp();
    xRevRange.mockReturnValueOnce(new Promise(() => {}));
    const reply = batch(STREAM_READ_COUNT);
    xRead.mockResolvedValueOnce(reply);

    expect(await client.xRead([{ key: STREAM_NAME, id: OFFSET }])).toBe(reply);
    // Already sent: it goes out before the adapter's next blocking XREAD on the same connection.
    expect(xRevRange).toHaveBeenCalledOnce();
  });

  it('passes a failed read on and does nothing after a failed check', async () => {
    const { client, read, xRead, xRevRange, dropped } = setUp();
    xRead.mockRejectedValueOnce(new Error('read failed'));
    await expect(client.xRead([{ key: STREAM_NAME, id: OFFSET }])).rejects.toThrow('read failed');

    xRevRange.mockRejectedValueOnce(new Error('Socket closed unexpectedly'));
    expect(await read(OFFSET, STREAM_READ_COUNT)).toEqual(batch(STREAM_READ_COUNT));

    expect(dropped).toEqual([]);
  });

  it('answers laps during the pause with one drop at its end, for the sockets of the last lap', async () => {
    const { lap, dropped, counted } = setUp();
    await lap();
    await lap();
    await vi.advanceTimersByTimeAsync(LAP_DROP_PAUSE_MS / 2);
    await lap();
    expect(dropped).toEqual([1]);
    // One timer for both: a second one would find nothing to drop and still lengthen the pause.
    expect(vi.getTimerCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(LAP_DROP_PAUSE_MS / 2);

    expect(dropped).toEqual([1, 3]);
    expect(await counted()).toBe(3);
  });

  it('drops ever more rarely while the replica is lapped again and again', async () => {
    const { lap, dropped } = setUp();
    const hour = 60 * 60_000;
    for (let passed = 0; passed < hour; passed += 5_000) {
      await lap();
      await vi.advanceTimersByTimeAsync(5_000);
    }

    // 0, 0:30, 1:30, 3:30, 7:30, then every 5 minutes.
    expect(dropped.length).toBeGreaterThan(5);
    expect(dropped.length).toBeLessThanOrEqual(5 + Math.ceil(hour / LAP_DROP_MAX_PAUSE_MS));
  });

  it('starts with the short pause again after a quiet time', async () => {
    const { lap, dropped } = setUp();
    await lap();
    await lap();
    await vi.advanceTimersByTimeAsync(LAP_DROP_PAUSE_MS);
    expect(dropped).toHaveLength(2);

    await vi.advanceTimersByTimeAsync(LAP_DROP_MAX_PAUSE_MS);
    await lap();
    await lap();
    expect(dropped).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(LAP_DROP_PAUSE_MS);
    expect(dropped).toHaveLength(4);
  });

  /** Laps at these seconds; returns the seconds of the drops up to `until`. */
  const dropsFor = async (lapsAt: number[], until: number) => {
    const { lap, dropped } = setUp();
    const drops: number[] = [];
    for (let second = 0; second <= until; second += 1) {
      if (lapsAt.includes(second)) await lap();
      if (dropped.length > drops.length) drops.push(second);
      await vi.advanceTimersByTimeAsync(1_000);
    }
    return drops;
  };

  it('counts the quiet time from the last lap, not from the drop that waited', async () => {
    // Quiet from 211 to 511: the long pause after the drop at 450 no longer holds the next one.
    expect(await dropsFor([0, 1, 31, 91, 211, 511, 512], 600)).toEqual([
      0, 30, 90, 210, 450, 511, 541,
    ]);
  });

  it('keeps the short pause after a late drop when the quiet time has passed', async () => {
    // The lap at 451 is dropped at 750; the one at 751 comes 300 s after it.
    expect(await dropsFor([0, 1, 31, 91, 211, 451, 751], 800)).toEqual([
      0, 30, 90, 210, 450, 750, 780,
    ]);
  });

  it('does not keep the process alive for a waiting drop', async () => {
    const { lap } = setUp();
    await lap();
    const setTimer = vi.spyOn(globalThis, 'setTimeout');

    await lap();

    expect(setTimer).toHaveBeenCalledOnce();
    expect((setTimer.mock.results[0]!.value as NodeJS.Timeout).hasRef()).toBe(false);
  });

  it('forgets a waiting drop on shutdown', async () => {
    const { lap, dropped, watch } = setUp();
    await lap();
    await lap();

    watch.onApplicationShutdown();
    await vi.advanceTimersByTimeAsync(LAP_DROP_MAX_PAUSE_MS);

    expect(dropped).toEqual([1]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does nothing for a check answered after shutdown', async () => {
    const { read, xRevRange, dropped, watch, counted } = setUp();
    let answer: (kept: never[]) => void = () => {};
    xRevRange.mockReturnValueOnce(
      new Promise((resolve) => {
        answer = resolve;
      }),
    );
    await read(OFFSET, STREAM_READ_COUNT);

    watch.onApplicationShutdown();
    answer([]);
    await vi.advanceTimersByTimeAsync(0);

    expect(dropped).toEqual([]);
    expect(await counted()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});
