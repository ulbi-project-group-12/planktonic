import { appendFileSync } from 'node:fs';
import type { Page } from '@playwright/test';
import { createClient } from 'redis';

/** Temporary diagnosis of UL-251: presence keys of the member and the frames of a page. */
const MEMBER = '00000000-0000-7000-8000-000000000005';

export function diag(text: string): void {
  appendFileSync('/tmp/diag.log', `${new Date().toISOString()} ${text}\n`);
}

/** Writes the member's presence keys each time the set of sockets or the state changes. */
export async function watchPresence(): Promise<() => Promise<void>> {
  const client = createClient({ url: process.env.REDIS_URL });
  client.on('error', () => undefined);
  await client.connect();
  let last = '';
  const read = async () => {
    const [entries, state, score, time] = await Promise.all([
      client.zRangeWithScores(`presence:user:${MEMBER}`, 0, -1),
      client.hGetAll(`presence:state:${MEMBER}`),
      client.zScore('presence:index', MEMBER),
      client.sendCommand(['TIME']),
    ]);
    const now = Number((time as unknown as string[])[0]) * 1000;
    const key = JSON.stringify([entries.map((entry) => entry.value).sort(), state]);
    if (key === last) return;
    last = key;
    const left = entries.map((entry) => `${entry.value}+${String(entry.score - now)}ms`);
    diag(
      `REDIS sockets=[${left.join(' ')}] state=${JSON.stringify(state)} index=${String(score === null ? null : score - now)}`,
    );
  };
  await read();
  const timer = setInterval(() => void read().catch(() => undefined), 50);
  return async () => {
    clearInterval(timer);
    await read();
    client.destroy();
  };
}

export function watchFrames(page: Page, name: string): void {
  let count = 0;
  page.on('websocket', (socket) => {
    const id = `${name}#${String((count += 1))}`;
    diag(`${id} ws open ${/sid=([^&]+)/.exec(socket.url())?.[1] ?? ''}`);
    socket.on('framesent', ({ payload }) => {
      diag(`${id} > ${payload.toString().slice(0, 160)}`);
    });
    socket.on('framereceived', ({ payload }) => {
      diag(`${id} < ${payload.toString().slice(0, 160)}`);
    });
    socket.on('close', () => {
      diag(`${id} ws close`);
    });
  });
}
