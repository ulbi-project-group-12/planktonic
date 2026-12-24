// UL-906: the bounded Socket.IO stream, and a replica that fell behind it, on the UL-132 stand.
import type { INestApplication } from '@nestjs/common';
import { GetMessagesResponse } from '@app/contracts';
import { describe, expect, it, vi } from 'vitest';
import { MetricsService } from '../../src/core/metrics/metrics.service.js';
import {
  STREAM_MAX_LEN,
  STREAM_NAME,
  STREAM_READ_COUNT,
} from '../../src/core/realtime/redis-streams.adapter.js';
import { RealtimeService } from '../../src/modules/realtime/realtime.service.js';
import { createChannel, getMessages, postMessage } from './support/http.js';
import { useStand } from './support/stand.js';
import { caseTimeout, WAIT } from './support/wait.js';

const stand = useStand({ instances: ['test-api-1'] });

async function laps(app: INestApplication): Promise<number | undefined> {
  const metric = app.get(MetricsService).registry.getSingleMetric('realtime_stream_lapped_total')!;
  return (await metric.get()).values[0]?.value;
}

describe('the bounded Socket.IO stream', () => {
  // The Redis behaviour the lap watch rests on.
  it('answers a trimmed offset with the oldest kept entry and no error', async () => {
    const key = 'test:trimmed';
    const ids: string[] = [];
    for (let n = 1; n <= 5; n += 1) ids.push(await stand.redis.xAdd(key, '*', { n: String(n) }));
    await stand.redis.xTrim(key, 'MAXLEN', 2);

    const reply = (await stand.redis.xRead([{ key, id: ids[1]! }])) as
      { messages: { id: string }[] }[] | null;

    expect(reply?.[0]?.messages.map(({ id }) => id)).toEqual(ids.slice(3));
    expect(await stand.redis.xRevRange(key, ids[1]!, '-', { COUNT: 1 })).toEqual([]);
    expect(await stand.redis.xRevRange(key, ids[3]!, '-', { COUNT: 1 })).toHaveLength(1);
  });

  it(
    'closes the sockets of a lapped replica, whose client then reads the missed message over REST',
    async () => {
      // Apps of this test only: a drop starts a pause that must not reach another test.
      const first = await stand.startApp('test-api-lapped-1');
      const second = await stand.startApp('test-api-lapped-2');
      const channelId = await createChannel(stand.prisma);
      const clients = [await stand.connect(first, 'A'), await stand.connect(second, 'B')];
      const gone = clients.map(
        (client) =>
          new Promise<string>((resolve) => {
            client.once('disconnect', resolve);
          }),
      );

      // Committed, but its event is among the lost ones.
      const publish = vi
        .spyOn(first.get(RealtimeService), 'publishToChannel')
        .mockResolvedValue(undefined);
      expect((await postMessage(first, channelId, 'missed')).status).toBe(201);
      publish.mockRestore();
      // In one transaction, so both readers find their offset trimmed and a full batch after it.
      // The adapter ignores entries without `nsp`.
      const lap = stand.redis.multi();
      for (let n = 0; n < STREAM_READ_COUNT + 50; n += 1) lap.xAdd(STREAM_NAME, '*', { n: 'x' });
      lap.xTrim(STREAM_NAME, 'MAXLEN', STREAM_READ_COUNT + 10);
      await lap.exec();

      // The reason both the web and the native clients reconnect on.
      expect(await Promise.all(gone)).toEqual(['io server disconnect', 'io server disconnect']);
      expect([await laps(first), await laps(second)]).toEqual([1, 1]);

      const back = clients[1]!;
      const connected = new Promise<void>((resolve) => {
        back.once('connect', resolve);
      });
      back.connect();
      await connected;
      const response = await getMessages(second, channelId);
      const { messages } = GetMessagesResponse.parse(await response.json());
      expect(messages.map(({ body }) => body)).toEqual(['missed']);
      expect(back.connected).toBe(true);
    },
    caseTimeout(4),
  );

  it(
    'keeps the stream near its bound',
    async () => {
      const realtime = stand.apps[0]!.get(RealtimeService);
      const total = STREAM_MAX_LEN + 300;
      for (let n = 0; n < total; n += 1) realtime.emitDebugPing();

      await expect
        .poll(async () => (await stand.redis.xInfoStream(STREAM_NAME))['entries-added'], WAIT)
        .toBeGreaterThanOrEqual(total);
      // Approximate trimming (`~`) removes whole nodes of at most 100 entries.
      expect(await stand.redis.xLen(STREAM_NAME)).toBeLessThanOrEqual(STREAM_MAX_LEN + 200);
    },
    caseTimeout(2),
  );
});
