// What a message search may take from the database (UL-907): a time budget, a pool of its own and a
// per-user limit. Slow searches are made with a table lock and a full pool, not with a large corpus.
// The errors of the client and the pool are also pinned without a database, in
// search.repository.spec.ts. Run with `pnpm test:integration`.
import type { INestApplication } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { HttpErrorResponse, RateLimitedResponse } from '@app/contracts';
import { SearchPrismaService } from '../../src/core/prisma/search-prisma.service.js';
import { RATE_LIMIT_POLICIES } from '../../src/core/rate-limit/rate-limit.policies.js';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { DEFAULT_AUTHOR_ID } from '../../src/modules/messages/default-author.js';
import { getMessages, postMessage } from './support/http.js';
import { impersonate } from './support/impersonate.js';
import { searchHelpers } from './support/search.js';
import { useStand } from './support/stand.js';
import { LOCK_HOLD_TIMEOUT_MS, waitFor } from './support/wait.js';

const POOL_SIZE = 2;
const BUDGET_MS = 1500;

const stand = useStand({
  instances: ['test-api-1'],
  realtime: false,
  searchLimits: { budgetMs: BUDGET_MS, minStepMs: 200, poolSize: POOL_SIZE, poolWaitMs: 500 },
});

const { fixture, member, privateChannel, send, searchRaw, foundIds } = searchHelpers(stand);

/** Lets go of what a test still holds, also when it failed: the next one starts free. */
const releases: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const release of releases.splice(0)) await release();
});

/** Runs `begin` in a transaction of `client` and keeps it open until the returned call. */
async function hold(
  client: Pick<PrismaClient, '$transaction'>,
  begin: (tx: Parameters<Parameters<PrismaClient['$transaction']>[0]>[0]) => Promise<unknown>,
): Promise<() => Promise<void>> {
  const entered = Promise.withResolvers<undefined>();
  const released = Promise.withResolvers<undefined>();
  const transaction = client.$transaction(
    async (tx) => {
      await begin(tx);
      entered.resolve(undefined);
      await released.promise;
    },
    { timeout: LOCK_HOLD_TIMEOUT_MS },
  );
  await Promise.race([entered.promise, transaction]);
  const release = async (): Promise<void> => {
    released.resolve(undefined);
    await transaction;
  };
  releases.push(release);
  return release;
}

const searchPool = (app: INestApplication): SearchPrismaService =>
  app.get(SearchPrismaService, { strict: false });

/** Takes every connection of the app's search pool. */
async function holdSearchPool(app: INestApplication): Promise<() => Promise<void>> {
  const held = await Promise.all(
    Array.from({ length: POOL_SIZE }, () => hold(searchPool(app), (tx) => tx.$queryRaw`SELECT 1`)),
  );
  return async () => {
    for (const release of held) await release();
  };
}

const lockMessages = () =>
  hold(stand.prisma, (tx) => tx.$executeRaw`LOCK TABLE messages IN ACCESS EXCLUSIVE MODE`);

/** Statements of any connection that wait for a lock right now. */
async function waitingForLock(): Promise<number> {
  const [row] = await stand.prisma.$queryRaw<{ count: bigint }[]>`
    SELECT count(*) FROM pg_stat_activity
    WHERE datname = current_database() AND wait_event_type = 'Lock'`;
  return Number(row!.count);
}

describe('the time limit of a search', () => {
  it('answers 422 search.timeout, stops the query and leaves the connection clean', async () => {
    const f = await fixture();
    const message = await send(f.publicChannelId, 'release notes');
    const unlock = await lockMessages();

    // Answered while the lock is still held, so nothing but the limit can have ended the query.
    const response = await searchRaw(f.slug, { q: 'release' });
    expect(response.status).toBe(422);
    expect(HttpErrorResponse.parse(await response.json())).toEqual({
      statusCode: 422,
      code: 'search.timeout',
      message: 'The search took too long',
      error: 'Unprocessable Entity',
    });
    expect(await waitingForLock()).toBe(0);
    await unlock();

    const settings = await Promise.all(
      Array.from(
        { length: POOL_SIZE },
        () =>
          searchPool(stand.apps[0]!).$queryRaw<
            { timeout: string; threshold: string }[]
          >`SELECT current_setting('statement_timeout') AS timeout,
                 current_setting('pg_trgm.word_similarity_threshold', true) AS threshold,
                 pg_sleep(0.1)::text AS slept`,
      ),
    );
    for (const [row] of settings) {
      expect(row?.timeout).toBe('0');
      expect(row?.threshold ?? '0.6').not.toBe('0.5');
    }
    expect(await foundIds(f.slug, 'release')).toEqual([message.id]);
  });

  it('says the same whether or not a private channel holds the words', async () => {
    const f = await fixture();
    const outsider = await member(f);
    const channelId = await privateChannel(f);
    await send(channelId, 'secretplans rotation');
    await lockMessages();

    const hidden = await searchRaw(f.slug, { q: 'secretplans' }, outsider);
    const absent = await searchRaw(f.slug, { q: 'nosuchword' }, outsider);
    expect([hidden.status, absent.status]).toEqual([422, 422]);
    expect(await hidden.json()).toEqual(await absent.json());
  });

  it('does not change the answer for a workspace the caller is not in', async () => {
    const f = await fixture();
    const stranger = await member(await fixture());
    await lockMessages();
    expect((await searchRaw(f.slug, { q: 'release' }, stranger)).status).toBe(404);
  });
});

describe('the pool of the searches', () => {
  it('leaves sending, reading and access checks alone while searches hold all of it', async () => {
    const app = stand.apps[0]!;
    const f = await fixture();
    const stranger = await member(await fixture());
    const release = await holdSearchPool(app);

    // More searches than the whole pool of the app has connections, of several people.
    const people = await Promise.all(Array.from({ length: 4 }, () => member(f)));
    const searches = people.flatMap((id) =>
      ['one', 'two', 'three'].map((q) => searchRaw(f.slug, { q }, id)),
    );

    const sent = await postMessage(app, f.publicChannelId, 'still delivered');
    expect(sent.status).toBe(201);
    expect((await getMessages(app, f.publicChannelId)).status).toBe(200);
    expect((await searchRaw(f.slug, { q: 'release' }, stranger)).status).toBe(404);

    for (const response of await Promise.all(searches)) {
      expect(response.status).toBe(429);
      expect(RateLimitedResponse.parse(await response.json()).retryAfterMs).toBe(2000);
      expect(response.headers.get('retry-after')).toBe('2');
    }

    await release();
    await waitFor(async () => {
      expect(await foundIds(f.slug, 'delivered')).toHaveLength(1);
    });
  });
});

describe('the search limit of one person', () => {
  it('refuses the eleventh search in 5 s; others search and the same person still sends', async () => {
    const [BURST] = RATE_LIMIT_POLICIES.search;
    const f = await fixture();
    const other = await member(f);
    const started = Date.now();
    for (let i = 0; i < BURST.limit; i += 1) {
      expect((await searchRaw(f.slug, { q: `word${String(i)}` })).status).toBe(200);
    }
    const refused = await searchRaw(f.slug, { q: 'one more' });
    const nowhere = await searchRaw(`it-${randomUUID()}`, { q: 'one more' });
    // A fixed window opens at the first hit: past it a 200 would be a slow run, not a bug.
    expect(Date.now() - started, 'the searches took longer than the window').toBeLessThan(
      BURST.windowMs,
    );

    expect(refused.status).toBe(429);
    const body = RateLimitedResponse.parse(await refused.json());
    expect(body.retryAfterMs).toBeLessThanOrEqual(BURST.windowMs);
    expect(refused.headers.get('retry-after')).toBe(String(Math.ceil(body.retryAfterMs / 1000)));
    // Counted before the workspace is looked up, so a refusal does not tell whether it exists.
    expect(nowhere.status).toBe(429);

    expect((await searchRaw(f.slug, { q: 'one more' }, other)).status).toBe(200);
    expect(
      (await postMessage(stand.apps[0]!, f.publicChannelId, 'sent', undefined, DEFAULT_AUTHOR_ID))
        .status,
    ).toBe(201);
  });

  it('counts a support session for the administrator and journals its refusal once', async () => {
    const [BURST] = RATE_LIMIT_POLICIES.search;
    const f = await fixture();
    const person = await member(f);
    const support = await impersonate(stand, person);
    const asSupport = (q: string) => searchRaw(f.slug, { q }, undefined, support);
    const started = Date.now();
    for (let i = 0; i < BURST.limit; i += 1) {
      expect((await asSupport(`word${String(i)}`)).status).toBe(200);
    }
    const refused = await asSupport('onemore');
    // The same window for the person: only a count of their own can let them in.
    const own = await searchRaw(f.slug, { q: 'onemore' }, person);
    expect(Date.now() - started, 'the searches took longer than the window').toBeLessThan(
      BURST.windowMs,
    );
    expect(refused.status).toBe(429);
    expect(own.status).toBe(200);

    const journal = await stand.prisma.auditLog.findMany({
      where: {
        subjectUserId: person,
        action: { in: ['impersonation.request', 'impersonation.refused'] },
      },
    });
    expect(journal.filter((row) => row.action === 'impersonation.request')).toHaveLength(
      BURST.limit,
    );
    const refusals = journal.filter((row) => row.action === 'impersonation.refused');
    expect(refusals).toHaveLength(1);
    expect(refusals[0]?.meta).toMatchObject({
      route: '/api/workspaces/:slug/search/messages',
      refusal: 'request.rate_limited',
    });
    expect(JSON.stringify(refusals)).not.toContain('onemore');
  });
});
