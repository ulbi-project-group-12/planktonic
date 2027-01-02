// The integration stand (UL-132): Nest apps in one Vitest process, sharing one Postgres and one
// Redis, each with its own explicit instanceId, plus Socket.IO clients connected to them.
//
//   const stand = useStand({ instances: ['test-api-1', 'test-api-2'] });
//   it('...', async () => {
//     const [one, two] = stand.apps;
//     const b = await stand.connect(two!, 'B'); // signed in as the seeded user
//     const event = waitForEvent(b, MESSAGE_NEW_EVENT);
//     ...
//   });
//
// `useStand` registers its own hooks. `beforeAll` checks that the stores are test stores, opens
// Prisma and Redis and starts one app per entry of `instances`; `beforeEach` resets all data;
// `afterEach` closes whatever the test itself started (apps, clients, links); `afterAll` the rest.
// `stand.link(app)` + `connect(app, label, { through: link })` give a client whose network the
// test can drop and restore (support/network.ts, UL-133).
// Teardown always goes clients → links → apps → Redis → Prisma and reports every failure together.
import type { INestApplication, Type } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { PrismaPg } from '@prisma/adapter-pg';
import { createClient } from 'redis';
import { io, type Socket } from 'socket.io-client';
import { afterAll, afterEach, beforeAll, beforeEach } from 'vitest';
import { AppModule } from '../../../src/app.module.js';
import { configureApp } from '../../../src/app.setup.js';
import { INSTANCE_ID } from '../../../src/core/instance/instance-id.provider.js';
import {
  SEARCH_LIMITS,
  SEARCH_LIMITS_TOKEN,
  type SearchLimits,
} from '../../../src/core/prisma/search-limits.js';
import {
  RATE_LIMIT_POLICIES,
  RATE_LIMIT_POLICIES_TOKEN,
  type RateLimitPolicies,
} from '../../../src/core/rate-limit/rate-limit.policies.js';
import {
  PRESENCE_SERVICE_TIMINGS,
  PRESENCE_TIMINGS_TOKEN,
  type PresenceServiceTimings,
} from '../../../src/core/realtime/presence/presence.timings.js';
import { configureRealtime } from '../../../src/core/realtime/realtime.setup.js';
import { STREAM_NAME } from '../../../src/core/realtime/redis-streams.adapter.js';
import { PrismaClient } from '../../../src/generated/prisma/client.js';
import { cancelWaits, describeAs, EVENT_TIMEOUT_MS } from './events.js';
import { accessToken } from './http.js';
import { type NetworkLink, openLink } from './network.js';
import {
  assertConnectedToTestStores,
  assertTestDatabase,
  assertTestRedis,
  resetData,
  type TestRedis,
} from './reset.js';

export interface StandOptions {
  /** One app per id, started in `beforeAll` and kept for the whole file. */
  instances: readonly string[];
  /**
   * Install the Redis Streams adapter (`configureRealtime`), as `main.ts` does. Default true;
   * false gives the plain Socket.IO adapter, so apps do not see each other's broadcasts.
   */
  realtime?: boolean;
  /**
   * Extra modules loaded next to AppModule, for a spec that needs a route the app does not serve
   * yet (for example a probe behind an access rule no production route uses so far).
   */
  modules?: readonly Type[];
  /**
   * The per-user limits (UL-417) of every app. Default: the production ones. A spec that sends
   * faster than a user may on purpose (bulk history, parallel races) passes {@link NO_RATE_LIMITS}.
   */
  rateLimits?: RateLimitPolicies;
  /**
   * The presence clocks of every app (UL-237). Default: the production ones. A spec whose point
   * is the grace passes one no test outlives and moves the deadline in Redis itself.
   */
  presenceTimings?: PresenceServiceTimings;
  /** What a message search may take from the database (UL-907). Default: the production limits. */
  searchLimits?: SearchLimits;
}

/** Limits no test reaches: for specs whose point is not the limit. */
const UNREACHABLE = [{ limit: 1_000_000, windowMs: 60_000 }] as const;
export const NO_RATE_LIMITS: RateLimitPolicies = {
  'message.send': UNREACHABLE,
  'message.edit': UNREACHABLE,
  'message.change': UNREACHABLE,
  'conversation.open': UNREACHABLE,
  invite: UNREACHABLE,
  create: UNREACHABLE,
  'workspace.create': UNREACHABLE,
  schedule: UNREACHABLE,
  'push.test': UNREACHABLE,
  typing: UNREACHABLE,
  upload: UNREACHABLE,
  search: UNREACHABLE,
  'github.connect': UNREACHABLE,
  'github.pr_link': UNREACHABLE,
  'ai.provider_check': UNREACHABLE,
};

export interface StartOptions {
  realtime?: boolean;
}

export interface ConnectOptions {
  /**
   * The user the client is signed in as (UL-184): the stand opens a session for them and sends
   * its access token in the handshake. Default: the user seeded by resetData. The rooms are
   * read from the database during the handshake, so arrange memberships before connecting.
   */
  as?: string;
  /**
   * The exact handshake token instead of a fresh one for `as`; `null` sends no token at all.
   * For the refusal cases.
   */
  token?: string | null;
  /**
   * Connect through this link (from `stand.link(app)`) instead of straight to the app, with
   * socket.io's own reconnection on: after `link.drop()` the client keeps retrying and comes back
   * by itself once the link is restored, as a browser does after a network loss.
   */
  through?: NetworkLink;
}

/** Fast, deterministic backoff for clients behind a link: retries every 50..200 ms, no jitter. */
const RECONNECT_OPTIONS = {
  reconnection: true,
  reconnectionDelay: 50,
  reconnectionDelayMax: 200,
  randomizationFactor: 0,
} as const;

export interface Stand {
  /** The apps from `instances`, in the same order. */
  readonly apps: readonly INestApplication[];
  /** A client for test-only checks (CLIENT LIST, ...) on the stand's Redis database. */
  readonly redis: TestRedis;
  /** Direct database access for arranging and checking data. */
  readonly prisma: PrismaClient;
  /** Starts another app on port 0. Inside a test it is closed after that test. */
  startApp(instanceId: string, options?: StartOptions): Promise<INestApplication>;
  /** Closes an app early (the stand forgets it, so teardown does not close it twice). */
  closeApp(app: INestApplication): Promise<void>;
  instanceIdOf(app: INestApplication): string;
  /**
   * Connects a websocket-only client, signed in (`as`), and resolves on `connect`: the server
   * has then checked the token and joined the rooms. Without `through` it does not
   * reconnect. The label names the client in every waitForEvent timeout. Inside a test it is
   * closed after that test.
   */
  connect(app: INestApplication, label: string, options?: ConnectOptions): Promise<Socket>;
  /**
   * The same handshake, expected to be refused: resolves with the `connect_error` the client got
   * (its `data.code` says why) and rejects if the server let the client in.
   */
  refused(
    app: INestApplication,
    label: string,
    options?: Omit<ConnectOptions, 'through'>,
  ): Promise<Error & { data?: unknown }>;
  /**
   * A TCP link to `app` that the test can cut (`drop`) and restore, for a network-like loss
   * (support/network.ts). Inside a test it is closed after that test, after its clients.
   */
  link(app: INestApplication): Promise<NetworkLink>;
  /** Disconnects a client early and forgets it. */
  disconnect(client: Socket): void;
}

interface Scope {
  apps: INestApplication[];
  clients: Socket[];
  links: NetworkLink[];
}

function required(name: 'DATABASE_URL' | 'REDIS_URL'): string {
  const value = process.env[name];
  if (value === undefined || value === '') throw new Error(`The integration stand needs ${name}`);
  return value;
}

async function settle(label: string, tasks: (() => Promise<unknown>)[]): Promise<void> {
  const results = await Promise.allSettled(tasks.map((task) => task()));
  const failures = results.flatMap((result) =>
    result.status === 'rejected' ? [result.reason as unknown] : [],
  );
  if (failures.length > 0) throw new AggregateError(failures, label);
}

function closeClients(scope: Scope): void {
  for (const client of scope.clients.splice(0)) {
    cancelWaits(client);
    client.removeAllListeners();
    client.disconnect();
  }
}

async function closeLinks(scope: Scope): Promise<void> {
  const links = scope.links.splice(0);
  await settle(
    'Failed to close test links',
    links.map((link) => () => link.close()),
  );
}

async function closeApps(scope: Scope): Promise<void> {
  const apps = scope.apps.splice(0);
  await settle(
    'Failed to close test apps',
    apps.map((app) => () => app.close()),
  );
}

/** Links, then apps (even if a link failed to close): a link pipes into an app. Both errors count. */
async function closeLinksAndApps(scope: Scope): Promise<void> {
  const errors: unknown[] = [];
  await closeLinks(scope).catch((error: unknown) => errors.push(error));
  await closeApps(scope).catch((error: unknown) => errors.push(error));
  if (errors.length > 0) throw new AggregateError(errors, 'Failed to close test links and apps');
}

const READER_TIMEOUT_MS = 5_000;

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/**
 * `app.listen()` returns before the adapter's stream reader polls. That reader starts at `$` and
 * keeps `$` until it has read one entry, so until then every gap between two XREADs drops what
 * other instances emit. So: find the app's reader (its connection blocked in XREAD), watch its
 * commands with MONITOR, and add entries the adapter ignores (no `nsp`) until the reader issues
 * an XREAD from a real entry id. From then on it misses nothing.
 */
async function waitForStreamReader(redis: TestRedis, instanceId: string): Promise<void> {
  const name = `api:${instanceId}`;
  const deadline = Date.now() + READER_TIMEOUT_MS;
  const timedOut = (): Error =>
    new Error(`The Redis Streams reader of ${instanceId} did not start reading in time`);

  let addr: string | undefined;
  while (addr === undefined) {
    addr = (await redis.clientList()).find(
      (entry) => entry.name === name && entry.cmd === 'xread',
    )?.addr;
    if (addr !== undefined) break;
    if (Date.now() > deadline) throw timedOut();
    await sleep(20);
  }

  const monitor = redis.duplicate();
  monitor.on('error', () => {});
  await monitor.connect();
  try {
    const seen = { reading: false };
    // A MONITOR line: `<time> [<db> <addr>] "XREAD" "COUNT" "100" "BLOCK" "2000" "STREAMS" "socket.io" "<offset>"`.
    await monitor.monitor((line: string) => {
      if (line.includes(` ${addr}] "XREAD"`) && !line.endsWith(' "$"')) seen.reading = true;
    });
    while (!seen.reading) {
      if (Date.now() > deadline) throw timedOut();
      await redis.xAdd(STREAM_NAME, '*', { stand: 'reader-ready' });
      await sleep(50);
    }
  } finally {
    monitor.destroy();
  }
}

export function useStand(options: StandOptions): Stand {
  const realtimeDefault = options.realtime ?? true;
  const fileScope: Scope = { apps: [], clients: [], links: [] };
  const testScope: Scope = { apps: [], clients: [], links: [] };
  let current = fileScope;
  const apps: INestApplication[] = [];
  const instanceIds = new WeakMap<INestApplication, string>();
  let prisma: PrismaClient | undefined;
  let redis: TestRedis | undefined;

  const forget = <T>(list: T[], item: T): void => {
    const index = list.indexOf(item);
    if (index !== -1) list.splice(index, 1);
  };

  /** A client for `app` with its handshake token, tracked for teardown, not connected yet. */
  const open = async (
    app: INestApplication,
    label: string,
    { through, as, token }: ConnectOptions,
  ): Promise<Socket> => {
    const appUrl = await app.getUrl();
    if (through && through.target !== appUrl) {
      throw new Error(`Client "${label}": the link goes to ${through.target}, not ${appUrl}`);
    }
    const handshakeToken = token === undefined ? await accessToken(app, as) : token;
    const client = io(through?.url ?? appUrl, {
      autoConnect: false,
      transports: ['websocket'],
      ...(through ? RECONNECT_OPTIONS : { reconnection: false }),
      forceNew: true,
      timeout: EVENT_TIMEOUT_MS,
      // The contracts' SocketHandshakeAuth; a reconnect behind a link sends the same token.
      ...(handshakeToken === null ? {} : { auth: { token: handshakeToken } }),
    });
    describeAs(client, label, stand.instanceIdOf(app));
    current.clients.push(client);
    return client;
  };

  const stand: Stand = {
    get apps() {
      return apps;
    },
    get redis() {
      if (!redis) throw new Error('stand.redis is available from beforeAll on');
      return redis;
    },
    get prisma() {
      if (!prisma) throw new Error('stand.prisma is available from beforeAll on');
      return prisma;
    },

    async startApp(instanceId, start = {}) {
      // INSTANCE_ID is a provider, not env: ConfigModule caches one process.env for both apps.
      const moduleRef = await Test.createTestingModule({
        imports: [AppModule, ...(options.modules ?? [])],
      })
        .overrideProvider(INSTANCE_ID)
        .useValue(instanceId)
        .overrideProvider(RATE_LIMIT_POLICIES_TOKEN)
        .useValue(options.rateLimits ?? RATE_LIMIT_POLICIES)
        .overrideProvider(PRESENCE_TIMINGS_TOKEN)
        .useValue(options.presenceTimings ?? PRESENCE_SERVICE_TIMINGS)
        .overrideProvider(SEARCH_LIMITS_TOKEN)
        .useValue(options.searchLimits ?? SEARCH_LIMITS)
        .compile();
      // rawBody as main.ts creates the app: the GitHub webhook signature is checked over it.
      const app = configureApp(moduleRef.createNestApplication({ logger: false, rawBody: true }));
      current.apps.push(app);
      instanceIds.set(app, instanceId);
      const realtime = start.realtime ?? realtimeDefault;
      if (realtime) await configureRealtime(app);
      await app.listen(0, '127.0.0.1');
      if (realtime) await waitForStreamReader(stand.redis, instanceId);
      return app;
    },

    async closeApp(app) {
      forget(fileScope.apps, app);
      forget(testScope.apps, app);
      forget(apps, app);
      await app.close();
    },

    instanceIdOf(app) {
      const id = instanceIds.get(app);
      if (id === undefined) throw new Error('This app was not started by the stand');
      return id;
    },

    async connect(app, label, connectOptions = {}) {
      const client = await open(app, label, connectOptions);
      await new Promise<void>((resolve, reject) => {
        const onConnect = (): void => {
          client.off('connect_error', onError);
          resolve();
        };
        const onError = (error: Error): void => {
          client.off('connect', onConnect);
          reject(new Error(`Client "${label}" could not connect`, { cause: error }));
        };
        client.once('connect', onConnect);
        client.once('connect_error', onError);
        client.connect();
      });
      return client;
    },

    async refused(app, label, connectOptions = {}) {
      const client = await open(app, label, connectOptions);
      return new Promise((resolve, reject) => {
        const onConnect = (): void => {
          client.off('connect_error', onError);
          reject(new Error(`Client "${label}" was let in, but a refusal was expected`));
        };
        const onError = (error: Error): void => {
          client.off('connect', onConnect);
          resolve(error);
        };
        client.once('connect', onConnect);
        client.once('connect_error', onError);
        client.connect();
      });
    },

    async link(app) {
      const link = await openLink(await app.getUrl());
      current.links.push(link);
      return link;
    },

    disconnect(client) {
      forget(fileScope.clients, client);
      forget(testScope.clients, client);
      // Disconnect first: its `disconnect` event rejects pending waitForEvent calls, as a test
      // expects. Recorder waits keep their own timers. Teardown cancels instead (closeClients).
      client.disconnect();
      client.removeAllListeners();
    },
  };

  beforeAll(async () => {
    const databaseUrl = required('DATABASE_URL');
    const redisUrl = required('REDIS_URL');
    assertTestDatabase(databaseUrl);
    assertTestRedis(redisUrl);

    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: databaseUrl }) });
    redis = createClient({
      url: redisUrl,
      socket: { reconnectStrategy: false, connectTimeout: 3_000 },
    });
    redis.on('error', () => {});
    await redis.connect();
    await assertConnectedToTestStores(prisma, redis);
    await resetData(prisma, redis);

    current = fileScope;
    for (const id of options.instances) apps.push(await stand.startApp(id));
  });

  beforeEach(async () => {
    await resetData(stand.prisma, stand.redis);
    current = testScope;
  });

  afterEach(async () => {
    current = fileScope;
    closeClients(testScope);
    await closeLinksAndApps(testScope);
  });

  afterAll(async () => {
    closeClients(testScope);
    closeClients(fileScope);
    try {
      await settle('Failed to close the stand', [
        () => closeLinksAndApps(testScope),
        () => closeLinksAndApps(fileScope),
      ]);
    } finally {
      apps.length = 0;
      redis?.destroy();
      await prisma?.$disconnect();
    }
  });

  return stand;
}
