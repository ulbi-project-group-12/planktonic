// Load scenario (UL-426): N clients split evenly across the api replicas behind Traefik, each
// signed in as its own load user (seed of UL-425), each sending messages with its own
// `clientMsgId` into the load channel. At the end it reconciles what was sent against the
// database (REST history after the baseline seq) and against what every client got as
// `message:new`, and prints losses, duplicates, order and p95 send → `message:new`.
//
//   pnpm load:run              # defaults below, against the dev replicas (profile `realtime`)
//   LOAD_CLIENTS=5 LOAD_MESSAGES_PER_CLIENT=10 pnpm load:run    # the small first run
//
// Tool: a plain socket.io-client script, as Socket.IO's own load-testing guide suggests; Artillery
// cannot count server → client events. Exit 0 only for a clean run (see `failures`).
//
// Instances: Traefik pins a client to a replica with the sticky cookie (default `io_srv`). The
// script first collects one cookie per replica from `GET /api/health` (each answer names its
// `instanceId`), hands the cookies out round-robin, and checks every client's cookie against
// `/api/health` again before it connects, so "25 + 25" is proven, not assumed.
import { performance } from 'node:perf_hooks';
import { randomUUIDv7 } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  GetMessagesResponse,
  LoginResponseSchema,
  MESSAGE_NEW_EVENT,
  MessageNewEvent,
  MessageResponse,
  SOCKET_PATH,
} from '@app/contracts';
import { io, type Socket } from 'socket.io-client';
import { LONG_CHANNEL_ID } from '../prisma/seed-ids.js';
import {
  type ClientReceipts,
  failures,
  formatReport,
  type Receipt,
  reconcile,
  type SentMessage,
  type StoredMessage,
} from './reconcile.js';
import { cookieValue, loadUserEmail } from './sticky.js';

function intFromEnv(name: string, fallback: number, min: number): number {
  const raw = process.env[name];
  const value = raw === undefined || raw === '' ? fallback : Number(raw);
  if (!Number.isInteger(value) || value < min) {
    throw new Error(`${name} must be an integer ≥ ${String(min)}, got "${raw ?? ''}"`);
  }
  return value;
}

const BASE_URL = (process.env.LOAD_BASE_URL ?? 'http://127.0.0.1:58080').replace(/\/+$/, '');
const CLIENTS = intFromEnv('LOAD_CLIENTS', 50, 1);
const MESSAGES_PER_CLIENT = intFromEnv('LOAD_MESSAGES_PER_CLIENT', 20, 1);
const SEND_INTERVAL_MS = intFromEnv('LOAD_SEND_INTERVAL_MS', 1000, 0);
const SETTLE_MS = intFromEnv('LOAD_SETTLE_MS', 10_000, 0);
const EXPECTED_INSTANCES = intFromEnv('LOAD_EXPECTED_INSTANCES', 2, 1);
const MAX_SEND_ATTEMPTS = intFromEnv('LOAD_MAX_SEND_ATTEMPTS', 5, 1);
const COOKIE_NAME = process.env.LOAD_COOKIE_NAME ?? 'io_srv';
const CHANNEL_ID = process.env.LOAD_CHANNEL_ID ?? LONG_CHANNEL_ID;
// The load seed's development-only password (README "Long-history channel and load seed").
const PASSWORD = process.env.LOAD_PASSWORD ?? 'load-dev-password';
const REQUEST_TIMEOUT_MS = 15_000;

if (!/^https?:\/\//.test(BASE_URL)) {
  throw new Error(`LOAD_BASE_URL must start with http:// or https://, got "${BASE_URL}"`);
}

interface Client {
  index: number;
  email: string;
  instanceId: string;
  cookie: string;
  token: string;
  socket: Socket | null;
  receipts: Receipt[];
}

const stats = { rateLimited: 0, retries: 0, sendErrors: 0 };

async function request(path: string, init: RequestInit & { cookie?: string; token?: string } = {}) {
  const { cookie, token, headers, ...rest } = init;
  return fetch(`${BASE_URL}${path}`, {
    ...rest,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    headers: {
      ...(cookie === undefined ? {} : { cookie: `${COOKIE_NAME}=${cookie}` }),
      ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
      ...(headers as Record<string, string> | undefined),
    },
  });
}

async function instanceOf(cookie?: string): Promise<{ instanceId: string; cookie: string | null }> {
  const response = await request('/api/health', cookie === undefined ? {} : { cookie });
  if (response.status !== 200) {
    throw new Error(`GET /api/health answered ${String(response.status)}`);
  }
  const body = (await response.json()) as { instanceId?: unknown };
  if (typeof body.instanceId !== 'string') {
    throw new Error('GET /api/health has no instanceId');
  }
  return {
    instanceId: body.instanceId,
    cookie: cookieValue(response.headers.getSetCookie(), COOKIE_NAME),
  };
}

/** One sticky cookie per replica, from cookie-less health checks that Traefik spreads around. */
async function discoverInstances(): Promise<Map<string, string>> {
  const cookies = new Map<string, string>();
  for (let attempt = 0; attempt < 50 && cookies.size < EXPECTED_INSTANCES; attempt++) {
    const { instanceId, cookie } = await instanceOf();
    if (cookie !== null && !cookies.has(instanceId)) {
      cookies.set(instanceId, cookie);
    }
  }
  if (cookies.size < EXPECTED_INSTANCES) {
    throw new Error(
      `Found ${String(cookies.size)} replicas with a ${COOKIE_NAME} cookie, expected ` +
        `${String(EXPECTED_INSTANCES)}. Is the request going through Traefik (scripts/check-sticky.sh)?`,
    );
  }
  return cookies;
}

async function signIn(index: number, instanceId: string, cookie: string): Promise<Client> {
  const pinned = await instanceOf(cookie);
  if (pinned.instanceId !== instanceId) {
    throw new Error(
      `Client ${String(index + 1)}: ${COOKIE_NAME} should pin ${instanceId}, reached ${pinned.instanceId}`,
    );
  }
  const email = loadUserEmail(index + 1);
  const response = await request('/api/auth/login', {
    method: 'POST',
    cookie,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password: PASSWORD }),
  });
  if (response.status !== 200) {
    throw new Error(
      `Sign-in of ${email} answered ${String(response.status)}. Run \`pnpm db:seed:load\` ` +
        `with SEED_USER_COUNT ≥ ${String(CLIENTS)} first.`,
    );
  }
  const { accessToken } = LoginResponseSchema.parse(await response.json());
  return { index, email, instanceId, cookie, token: accessToken, socket: null, receipts: [] };
}

function connect(client: Client): Promise<void> {
  const socket = io(BASE_URL, {
    path: SOCKET_PATH,
    auth: { token: client.token },
    // Node's client sends these headers on polling and on the WebSocket upgrade alike, so the
    // sticky cookie keeps the whole session on its replica.
    extraHeaders: { cookie: `${COOKIE_NAME}=${client.cookie}` },
    reconnection: false,
    timeout: REQUEST_TIMEOUT_MS,
  });
  client.socket = socket;
  socket.on(MESSAGE_NEW_EVENT, (payload: unknown) => {
    const receivedAt = performance.now();
    const parsed = MessageNewEvent.safeParse(payload);
    if (parsed.success && parsed.data.message.channelId === CHANNEL_ID) {
      client.receipts.push({
        clientMsgId: parsed.data.message.clientMsgId,
        seq: BigInt(parsed.data.message.seq),
        receivedAt,
      });
    }
  });
  return new Promise((resolve, reject) => {
    socket.once('connect', () => {
      resolve();
    });
    socket.once('connect_error', (error) => {
      reject(new Error(`Client ${String(client.index + 1)} could not connect: ${error.message}`));
    });
  });
}

/** POST one message, retrying the same `clientMsgId` on 429 / 5xx / network errors (idempotent). */
async function send(client: Client, sent: SentMessage[]): Promise<void> {
  const clientMsgId = randomUUIDv7();
  const body = `load ${String(client.index + 1)} ${clientMsgId}`;
  for (let attempt = 1; attempt <= MAX_SEND_ATTEMPTS; attempt++) {
    const sentAt = performance.now();
    let status: number;
    let retryAfterMs = 500 * attempt;
    try {
      const response = await request(`/api/channels/${CHANNEL_ID}/messages`, {
        method: 'POST',
        cookie: client.cookie,
        token: client.token,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ clientMsgId, body }),
      });
      status = response.status;
      if (status === 200 || status === 201) {
        MessageResponse.parse(await response.json());
        sent.push({ clientMsgId, sender: client.index, sentAt });
        return;
      }
      const retryAfter = Number(response.headers.get('retry-after'));
      if (Number.isFinite(retryAfter) && retryAfter > 0) {
        retryAfterMs = retryAfter * 1000;
      }
      await response.body?.cancel();
    } catch {
      status = 0; // timeout or connection error: the message may or may not be stored
    }
    if (status === 429) {
      stats.rateLimited += 1;
    } else if (status !== 0 && status < 500) {
      break; // a 4xx other than 429 will not change on retry
    }
    if (attempt < MAX_SEND_ATTEMPTS) {
      stats.retries += 1;
      await sleep(retryAfterMs);
    }
  }
  stats.sendErrors += 1;
  console.error(`Client ${String(client.index + 1)}: gave up on ${clientMsgId}`);
}

async function page(token: string, query: Record<string, string>): Promise<GetMessagesResponse> {
  const search = new URLSearchParams(query).toString();
  const response = await request(`/api/channels/${CHANNEL_ID}/messages?${search}`, { token });
  if (response.status !== 200) {
    throw new Error(`GET messages answered ${String(response.status)}`);
  }
  return GetMessagesResponse.parse(await response.json());
}

async function baselineSeq(token: string): Promise<bigint> {
  const newest = await page(token, { limit: '1' });
  const last = newest.messages.at(-1);
  return last === undefined ? 0n : BigInt(last.seq);
}

/** Every row after the baseline, paging forward with `afterSeq`. */
async function storedAfter(token: string, baseline: bigint): Promise<StoredMessage[]> {
  const rows: StoredMessage[] = [];
  let cursor = baseline;
  for (;;) {
    const result = await page(token, { afterSeq: String(cursor), limit: '100' });
    for (const message of result.messages) {
      rows.push({ clientMsgId: message.clientMsgId, seq: BigInt(message.seq) });
    }
    const last = result.messages.at(-1);
    if (!result.hasMore || last === undefined) {
      return rows;
    }
    cursor = BigInt(last.seq);
  }
}

async function clientLoop(client: Client, sent: SentMessage[]): Promise<void> {
  // Spread the clients' first sends over one interval so they do not all fire at once.
  await sleep(Math.floor((SEND_INTERVAL_MS * client.index) / CLIENTS));
  for (let i = 0; i < MESSAGES_PER_CLIENT; i++) {
    await send(client, sent);
    if (i < MESSAGES_PER_CLIENT - 1) {
      await sleep(SEND_INTERVAL_MS);
    }
  }
}

async function waitForDelivery(clients: readonly Client[], sent: readonly SentMessage[]) {
  const ids = sent.map((message) => message.clientMsgId);
  const deadline = performance.now() + SETTLE_MS;
  while (performance.now() < deadline) {
    const done = clients.every((client) => {
      const got = new Set(client.receipts.map((receipt) => receipt.clientMsgId));
      return ids.every((id) => got.has(id));
    });
    if (done) {
      return;
    }
    await sleep(200);
  }
}

async function main(): Promise<void> {
  console.log(
    `Load run against ${BASE_URL}: ${String(CLIENTS)} clients × ${String(MESSAGES_PER_CLIENT)} ` +
      `messages, every ${String(SEND_INTERVAL_MS)} ms, channel ${CHANNEL_ID}`,
  );
  const cookies = [...(await discoverInstances())];
  console.log(`Replicas: ${cookies.map(([id]) => id).join(', ')}`);

  const clients: Client[] = [];
  try {
    // Sequentially: the sign-in limiter counts concurrent attempts per IP (login-attempts.store).
    for (let index = 0; index < CLIENTS; index++) {
      const [instanceId, cookie] = cookies[index % cookies.length] ?? [];
      if (instanceId === undefined || cookie === undefined) {
        throw new Error('no replica to assign');
      }
      clients.push(await signIn(index, instanceId, cookie));
    }
    await Promise.all(clients.map((client) => connect(client)));
    console.log(`${String(clients.length)} clients connected`);

    const reader = clients[0];
    if (reader === undefined) {
      throw new Error('no clients');
    }
    const baseline = await baselineSeq(reader.token);

    const sent: SentMessage[] = [];
    const started = performance.now();
    await Promise.all(clients.map((client) => clientLoop(client, sent)));
    console.log(
      `Sent ${String(sent.length)} in ${((performance.now() - started) / 1000).toFixed(1)} s ` +
        `(429: ${String(stats.rateLimited)}, retries: ${String(stats.retries)}, ` +
        `gave up: ${String(stats.sendErrors)})`,
    );
    await waitForDelivery(clients, sent);

    const stored = await storedAfter(reader.token, baseline);
    const receipts: ClientReceipts[] = clients.map((client) => ({
      index: client.index,
      instanceId: client.instanceId,
      receipts: client.receipts,
    }));
    const report = reconcile(sent, stored, receipts, baseline);
    console.log('');
    console.log(formatReport(report));

    const problems = failures(report, EXPECTED_INSTANCES);
    if (stats.sendErrors > 0) {
      problems.push(`${String(stats.sendErrors)} messages could not be sent`);
    }
    console.log('');
    if (problems.length === 0) {
      console.log('PASS: no losses, no duplicates, order kept');
    } else {
      console.log(`FAIL: ${problems.join('; ')}`);
      process.exitCode = 1;
    }
  } finally {
    for (const client of clients) {
      client.socket?.disconnect();
    }
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 2;
});
