// The push subscription table on PostgreSQL (UL-361): one row per browser endpoint, owned by the
// last user who subscribed from it, and gone with its user.
import { describe, expect, it } from 'vitest';
import type { PrismaService } from '../../src/core/prisma/prisma.service.js';
import {
  MAX_PUSH_SUBSCRIPTIONS_PER_USER,
  PushSubscriptionsRepository,
} from '../../src/modules/push/push-subscriptions.repository.js';
import { useStand } from './support/stand.js';
import { LOCK_HOLD_TIMEOUT_MS } from './support/wait.js';

const stand = useStand({ instances: [], realtime: false });

function repository() {
  return new PushSubscriptionsRepository(stand.prisma as unknown as PrismaService);
}

function createUser(name: string) {
  return stand.prisma.user.create({
    data: { name, email: `${name}-${crypto.randomUUID()}@push.invalid`, passwordHash: '!' },
  });
}

/** A live web session of the user, as a sign-in creates it. */
async function signIn(userId: string, createdAt?: Date): Promise<string> {
  const { id } = await stand.prisma.session.create({
    data: {
      userId,
      refreshTokenHash: 'test',
      createdAt,
      expiresAt: new Date(Date.now() + 3_600_000),
    },
  });
  return id;
}

const subscription = (endpoint: string, auth = 'auth-1') => ({
  endpoint,
  keys: { p256dh: 'p256dh-1', auth },
});

it('keeps one row per browser: a second subscribe from it updates the keys and the owner', async () => {
  const ada = await createUser('ada');
  const adaSession = await signIn(ada.id);
  const grace = await createUser('grace');
  const graceSession = await signIn(grace.id);
  const endpoint = `https://push.example/${crypto.randomUUID()}`;
  const push = repository();

  await push.upsert(ada.id, adaSession, subscription(endpoint), 'Safari');
  await push.upsert(ada.id, adaSession, subscription(endpoint, 'auth-2'), 'Safari');
  expect(await push.listForUser(ada.id)).toEqual([
    expect.objectContaining({ endpoint, auth: 'auth-2' }),
  ]);

  // Grace signs in on the same computer and turns push on: Ada must not get her notifications.
  await push.upsert(grace.id, graceSession, subscription(endpoint, 'auth-3'), 'Safari');
  expect(await push.listForUser(ada.id)).toEqual([]);
  expect(await push.listForUser(grace.id)).toHaveLength(1);
});

it("rebinds a browser to B after A's session expired silently, and B's sign-out removes it", async () => {
  const ada = await createUser('ada');
  const adaSession = await signIn(ada.id);
  const bea = await createUser('bea');
  const beaSession = await signIn(bea.id);
  const endpoint = `https://push.example/${crypto.randomUUID()}`;
  const push = repository();
  await push.upsert(ada.id, adaSession, subscription(endpoint), 'Safari');

  // Ada's session ends without a sign-out, so nothing reaches the api. Bea signs in on the same
  // browser, and the web client sends the browser's unchanged subscription again (UL-361).
  await push.upsert(bea.id, beaSession, subscription(endpoint), 'Safari');
  expect(await push.listForUser(ada.id)).toEqual([]);
  expect(await push.listForUser(bea.id)).toEqual([expect.objectContaining({ endpoint })]);
  expect(await stand.prisma.pushSubscription.count({ where: { endpoint } })).toBe(1);

  // A stale tab of Ada's cannot take it back by unsubscribing; Bea's sign-out removes it.
  await push.deleteOwn(ada.id, endpoint);
  expect(await push.listForUser(bea.id)).toHaveLength(1);
  await push.deleteOwn(bea.id, endpoint);
  expect(await stand.prisma.pushSubscription.count({ where: { endpoint } })).toBe(0);
});

describe('a late save from an older sign-in (UL-1090)', () => {
  const EARLIER = new Date('2026-12-01T10:00:00.000Z');
  const LATER = new Date('2026-12-01T10:05:00.000Z');
  const ENDED = new Date('2026-12-01T10:06:00.000Z');

  async function adaThenBea() {
    const ada = await createUser('ada');
    const bea = await createUser('bea');
    return {
      ada: { id: ada.id, session: await signIn(ada.id, EARLIER) },
      bea: { id: bea.id, session: await signIn(bea.id, LATER) },
      endpoint: `https://push.example/${crypto.randomUUID()}`,
    };
  }

  it('leaves the browser with the newer sign-in and is not an error', async () => {
    const { ada, bea, endpoint } = await adaThenBea();
    const push = repository();
    await push.upsert(ada.id, ada.session, subscription(endpoint), 'Safari');
    await push.upsert(bea.id, bea.session, subscription(endpoint, 'auth-2'), 'Safari');
    const before = await stand.prisma.pushSubscription.findMany();
    expect(before).toMatchObject([{ userId: bea.id, sessionId: bea.session }]);

    // `true`: a 401 would send the browser to refresh a session that is fine.
    expect(await push.upsert(ada.id, ada.session, subscription(endpoint), 'Safari')).toBe(true);
    expect(await stand.prisma.pushSubscription.findMany()).toEqual(before);

    // An ended session still gets `false`, whoever holds the browser.
    await stand.prisma.session.update({
      where: { id: ada.session },
      data: { revokedAt: ENDED },
    });
    expect(await push.upsert(ada.id, ada.session, subscription(endpoint), 'Safari')).toBe(false);
  });

  it.each([
    ['revoked', { revokedAt: ENDED }],
    ['expired', { expiresAt: ENDED }],
  ])('takes the browser over once the newer sign-in is %s', async (_name, end) => {
    const { ada, bea, endpoint } = await adaThenBea();
    const push = repository();
    await push.upsert(bea.id, bea.session, subscription(endpoint), 'Safari');
    await stand.prisma.session.update({ where: { id: bea.session }, data: end });

    expect(await push.upsert(ada.id, ada.session, subscription(endpoint), 'Safari')).toBe(true);
    expect(await stand.prisma.pushSubscription.findMany()).toMatchObject([
      { userId: ada.id, sessionId: ada.session },
    ]);
  });

  it('binds a row without a session, saved before rows had one', async () => {
    const { ada, bea, endpoint } = await adaThenBea();
    const push = repository();
    await push.upsert(bea.id, bea.session, subscription(endpoint), 'Safari');
    await stand.prisma.pushSubscription.updateMany({ data: { sessionId: null } });

    await push.upsert(ada.id, ada.session, subscription(endpoint), 'Safari');
    expect(await stand.prisma.pushSubscription.findMany()).toMatchObject([
      { userId: ada.id, sessionId: ada.session },
    ]);
  });
});

it('lets a user remove only their own subscription', async () => {
  const ada = await createUser('ada');
  const adaSession = await signIn(ada.id);
  const grace = await createUser('grace');
  const endpoint = `https://push.example/${crypto.randomUUID()}`;
  const push = repository();
  await push.upsert(ada.id, adaSession, subscription(endpoint), null);

  await push.deleteOwn(grace.id, endpoint);
  expect(await push.listForUser(ada.id)).toHaveLength(1);

  await push.deleteOwn(ada.id, endpoint);
  expect(await push.listForUser(ada.id)).toEqual([]);
});

it('deletes gone subscriptions by id and drops all of them with their user', async () => {
  const ada = await createUser('ada');
  const adaSession = await signIn(ada.id);
  const push = repository();
  await push.upsert(
    ada.id,
    adaSession,
    subscription(`https://push.example/${crypto.randomUUID()}`),
    null,
  );
  await push.upsert(
    ada.id,
    adaSession,
    subscription(`https://push.example/${crypto.randomUUID()}`),
    null,
  );
  const [first] = await push.listForUser(ada.id);

  await push.deleteByIds([first!.id]);
  expect(await push.listForUser(ada.id)).toHaveLength(1);

  await stand.prisma.user.delete({ where: { id: ada.id } });
  expect(await stand.prisma.pushSubscription.count({ where: { userId: ada.id } })).toBe(0);
});

it('does not wait for a row that a revoke is deleting, so the two cannot deadlock', async () => {
  const ada = await createUser('ada');
  const adaSession = await signIn(ada.id);
  const push = repository();
  for (const name of ['one', 'two'])
    await push.upsert(ada.id, adaSession, subscription(`https://push.example/${name}`), null);
  const [locked, free] = await push.listForUser(ada.id);

  await stand.prisma.$transaction(
    async (tx) => {
      await tx.$queryRaw`SELECT 1 FROM push_subscriptions WHERE id = ${locked!.id}::uuid FOR UPDATE`;
      // Returns while the other transaction still holds its row.
      expect(await push.deleteByIds([locked!.id, free!.id])).toBe(1);
    },
    { timeout: LOCK_HOLD_TIMEOUT_MS },
  );
  expect((await push.listForUser(ada.id)).map(({ id }) => id)).toEqual([locked!.id]);
});

it('keeps at most MAX_PUSH_SUBSCRIPTIONS_PER_USER browsers per user, dropping the oldest', async () => {
  const ada = await createUser('ada');
  const adaSession = await signIn(ada.id);
  const push = repository();
  const endpoints = Array.from(
    { length: MAX_PUSH_SUBSCRIPTIONS_PER_USER + 2 },
    (_, index) => `https://push.example/${String(index)}-${crypto.randomUUID()}`,
  );
  for (const endpoint of endpoints)
    await push.upsert(ada.id, adaSession, subscription(endpoint), null);

  const kept = (await push.listForUser(ada.id)).map(({ endpoint }) => endpoint);
  expect(kept).toHaveLength(MAX_PUSH_SUBSCRIPTIONS_PER_USER);
  expect(kept).not.toContain(endpoints[0]);
  expect(kept).not.toContain(endpoints[1]);
  expect(kept).toContain(endpoints.at(-1));
});

it('does not count a browser of an expired session it could not delete towards the limit', async () => {
  const ada = await createUser('ada');
  const adaSession = await signIn(ada.id);
  const expiredSession = await signIn(ada.id);
  const push = repository();
  const save = async (name: string, sessionId = adaSession) => {
    const endpoint = `https://push.example/${name}`;
    expect(await push.upsert(ada.id, sessionId, subscription(endpoint), null)).toBe(true);
    return endpoint;
  };
  const live: string[] = [];
  for (let index = 1; index < MAX_PUSH_SUBSCRIPTIONS_PER_USER; index += 1)
    live.push(await save(`live-${String(index)}`));
  // The newest row, so by age alone it would stay and push a live one out.
  const expired = await save('expired', expiredSession);
  await stand.prisma.session.update({
    where: { id: expiredSession },
    data: { expiresAt: new Date(Date.now() - 1000) },
  });

  const kept = async () => (await push.listForUser(ada.id)).map(({ endpoint }) => endpoint).sort();
  await stand.prisma.$transaction(
    async (tx) => {
      await tx.$queryRaw`SELECT 1 FROM push_subscriptions WHERE endpoint = ${expired} FOR UPDATE`;
      // The twentieth live browser: nothing has to go.
      live.push(await save('live-20'));
      expect(await kept()).toEqual([...live].sort());
      // The twenty-first: the oldest live one goes.
      live.push(await save('live-21'));
      expect(await kept()).toEqual(live.slice(1).sort());
    },
    { timeout: LOCK_HOLD_TIMEOUT_MS },
  );
  // Nobody holds the expired row any more, so the next save takes it.
  await save('live-21');
  expect(await stand.prisma.pushSubscription.count({ where: { endpoint: expired } })).toBe(0);
  expect(await kept()).toEqual(live.slice(1).sort());
});
