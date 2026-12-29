import { request as playwrightRequest } from '@playwright/test';
import { createClient } from 'redis';
import { appendFileSync } from 'node:fs';
import { seedUsers } from './seed-users.js';

const MEMBER = '00000000-0000-7000-8000-000000000005';

export function log(text: string): void {
  appendFileSync('/tmp/ghost.log', `${new Date().toISOString()} ${text}\n`);
}

/** The member's live socket entries and announced state. */
export async function logPresence(when: string): Promise<void> {
  const client = createClient({ url: process.env.REDIS_URL });
  await client.connect();
  try {
    const entries = await client.zRange(`presence:user:${MEMBER}`, 0, -1);
    const state = await client.hGetAll(`presence:state:${MEMBER}`);
    log(`${when}: seed member entries=${JSON.stringify(entries)} state=${JSON.stringify(state)}`);
  } finally {
    client.destroy();
  }
}

/** A seed member's page that dies between two polls: its socket hangs until the ping timeout. */
export async function leaveGhost(baseURL: string): Promise<void> {
  const api = await playwrightRequest.newContext({ baseURL });
  const login = await api.post('/api/auth/login', {
    data: { email: seedUsers.member.email, password: seedUsers.member.password },
  });
  const { accessToken } = (await login.json()) as { accessToken: string };
  const url = '/socket.io/?EIO=4&transport=polling';
  const open = await (await api.get(url)).text();
  const { sid } = JSON.parse(open.slice(1)) as { sid: string };
  const own = `${url}&sid=${sid}`;
  await api.post(own, {
    headers: { 'content-type': 'text/plain' },
    data: `40${JSON.stringify({ token: accessToken })}`,
  });
  const connect = await (await api.get(own)).text();
  await api.dispose();
  log(`ghost left, server said ${connect.slice(0, 12)}`);
}
