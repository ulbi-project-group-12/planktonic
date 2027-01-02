import { IDBFactory, IDBObjectStore } from 'fake-indexeddb';
import { PRODUCT_SLUG } from '@app/config/product';
import type { MessageResponse } from '@app/contracts';
import type { StoredSend } from '@/shared/api';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OutgoingMessage } from './outgoing-messages';

const CHANNEL = '0190f5a2-7c1e-7b3a-9f4d-2a6b8c1d0e5f';
const OTHER_CHANNEL = '0190f5a2-7c1e-7b3a-9f4d-2a6b8c1d0e60';
const USER = '019a8f00-0000-7000-8000-000000000004';
const OTHER_USER = '019a8f00-0000-7000-8000-000000000005';
const THIRD_USER = '019a8f00-0000-7000-8000-000000000006';
const ID_A = '0190F5A2-7C1E-7B3A-9F4D-00000000000A';
const ID_B = '0190f5a2-7c1e-7b3a-9f4d-00000000000b';
const ID_C = '0190f5a2-7c1e-7b3a-9f4d-00000000000c';

type Drafts = typeof import('./composer-drafts');
type Api = typeof import('@/shared/api');

interface Page {
  drafts: Drafts;
  api: Api;
}

/** A repeatable source of chance (mulberry32). */
const chance = (seed: number) => {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
  };
};

const tokenOf = (sub: string) => `header.${btoa(JSON.stringify({ sub }))}.signature`;

let pages: Page[] = [];

/** Loads a "page": fresh module instances (a new tab id) over the same IndexedDB, as after a reload. */
async function loadPage(): Promise<Page> {
  vi.resetModules();
  const drafts = await import('./composer-drafts');
  const api = await import('@/shared/api');
  const page = { drafts, api };
  pages.push(page);
  return page;
}

/** Loads a page and restores the stored sends for the signed-in user, as the channel feed does. */
async function openPage(userId = USER): Promise<Page> {
  const page = await loadPage();
  await page.drafts.restorePendingSends(userId);
  return page;
}

/** Closes a page: its pending writes land first, then its connection closes. */
async function closePage(page: Page): Promise<void> {
  await page.api.readStoredSends();
  await page.api.closeOutboxStorage();
}

function pending(clientMsgId: string, body: string, createdAt: number): OutgoingMessage {
  return { clientMsgId, body, createdAt, status: 'pending' };
}

function bodies(sends: readonly { readonly row: unknown }[]): unknown[] {
  return sends.map((send) => (send.row as OutgoingMessage).body).sort();
}

/** How many records there are, the damaged ones included. */
const countRecords = () =>
  new Promise<number>((resolve) => {
    const opening = indexedDB.open(`${PRODUCT_SLUG}_outbox`);
    opening.onsuccess = () => {
      const count = opening.result.transaction('sends').objectStore('sends').count();
      count.onsuccess = () => {
        opening.result.close();
        resolve(count.result);
      };
    };
  });

/** Storage that can be read but takes no change, as on a full disk: until restored, or once. */
function refuseWrites({ once = false } = {}) {
  const put = vi.spyOn(IDBObjectStore.prototype, 'put');
  const refuse = function (this: IDBObjectStore) {
    this.transaction.abort();
    return undefined as never;
  };
  return once ? put.mockImplementationOnce(refuse) : put.mockImplementation(refuse);
}

/** A browser that cannot say which pages are open. */
function stubNoAnswer(): void {
  Object.defineProperty(navigator, 'locks', {
    configurable: true,
    value: {
      request: () => new Promise(() => undefined),
      query: () => Promise.reject(new Error('no answer')),
    },
  });
}

const lockOf = (tabId: string) => ({
  name: `${PRODUCT_SLUG}_outbox_tab_${tabId}`,
  mode: 'exclusive',
});

/** Makes `navigator.locks.query()` report these tab locks as held by open pages. */
function stubLiveTabs(tabIds: readonly string[], { grant = false } = {}): void {
  Object.defineProperty(navigator, 'locks', {
    configurable: true,
    value: {
      // `grant`: runs what waits for a lock, such as a sign-out.
      request: (...args: unknown[]) =>
        grant ? (args.at(-1) as () => unknown)() : new Promise(() => undefined),
      query: () =>
        Promise.resolve({
          held: tabIds.map(lockOf),
          pending: [],
        }),
    },
  });
}

// The first import transforms the whole `@/shared/api` graph; later fresh imports reuse it.
beforeAll(async () => {
  await import('./composer-drafts');
}, 60_000);

beforeEach(() => {
  vi.stubGlobal('indexedDB', new IDBFactory());
  pages = [];
});

afterEach(async () => {
  for (const page of pages) await page.api.closeOutboxStorage();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  Reflect.deleteProperty(navigator, 'locks');
});

describe('unsent messages across a reload (UL-194)', () => {
  it('brings a failed send back in its channel, retryable, with the same failure', async () => {
    const first = await openPage();
    first.drafts.addPendingChannelSend(CHANNEL, pending(ID_A, 'hello', 100));
    first.drafts.failPendingChannelSend(CHANNEL, ID_A, { retryable: true, reason: 'offline' });
    await closePage(first);

    const second = await openPage();
    expect(second.drafts.getPendingChannelSend(CHANNEL, ID_A)).toEqual({
      clientMsgId: ID_A,
      body: 'hello',
      createdAt: 100,
      status: 'failed',
      failure: { retryable: true, reason: 'offline' },
    });
    expect(second.drafts.getPendingChannelSend(OTHER_CHANNEL, ID_A)).toBeUndefined();
  });

  it('brings a send refused by a rate limit back without its wait, so Retry is on (UL-419)', async () => {
    const first = await openPage();
    const wait = { wallEnd: Date.now() + 60_000, monotonicEnd: 90_000, ms: 60_000 };
    const failure = { retryable: true, reason: 'rate_limited', status: 429 } as const;
    first.drafts.addPendingChannelSend(CHANNEL, pending(ID_A, 'hello', 100));
    first.drafts.failPendingChannelSend(CHANNEL, ID_A, { ...failure, wait });
    await closePage(first);

    const second = await openPage();
    expect(second.drafts.getPendingChannelSend(CHANNEL, ID_A)).toMatchObject({ failure });
    expect(second.drafts.getPendingChannelSend(CHANNEL, ID_A)).not.toHaveProperty('failure.wait');
  });

  it('turns a send that was in flight into a failed one with an unknown outcome', async () => {
    const first = await openPage();
    first.drafts.addPendingChannelSend(CHANNEL, pending(ID_A, 'in flight', 100));
    await closePage(first);

    const second = await openPage();
    expect(second.drafts.getPendingChannelSend(CHANNEL, ID_A)).toEqual({
      clientMsgId: ID_A,
      body: 'in flight',
      createdAt: 100,
      status: 'failed',
      failure: { retryable: true, reason: 'interrupted', outcomeUnknown: true },
      uncertain: true,
    });
    // Retry flips it back to pending, still uncertain, under the same key.
    expect(second.drafts.retryPendingChannelSend(CHANNEL, ID_A)).toBe(true);
    expect(second.drafts.getPendingChannelSend(CHANNEL, ID_A)).toMatchObject({
      status: 'pending',
      uncertain: true,
    });
  });

  it.each(['pending', 'failed'])(
    'brings a %s send back with its files, also for Retry',
    async (status) => {
      const attachmentIds = [OTHER_CHANNEL];
      const first = await openPage();
      // Files alone: without them there would be nothing to send.
      first.drafts.addPendingChannelSend(CHANNEL, { ...pending(ID_A, '', 100), attachmentIds });
      if (status === 'failed') {
        first.drafts.failPendingChannelSend(CHANNEL, ID_A, { retryable: true, reason: 'offline' });
      }
      await closePage(first);

      const { drafts } = await openPage();
      expect(drafts.getPendingChannelSend(CHANNEL, ID_A)).toMatchObject({
        status: 'failed',
        attachmentIds,
      });
      drafts.retryPendingChannelSend(CHANNEL, ID_A);
      expect(drafts.getPendingChannelSend(CHANNEL, ID_A)).toMatchObject({
        status: 'pending',
        attachmentIds,
      });
    },
  );

  it('keeps what was in the field of a send that shares a scheduled key, also for Retry (UL-1051)', async () => {
    const draft = { text: '@Ann hi', mentions: [{ label: 'Ann', userId: OTHER_CHANNEL }] };
    const first = await openPage();
    first.drafts.addPendingChannelSend(CHANNEL, { ...pending(ID_A, 'hi', 100), draft });
    // As `onMutate` does: the same send again, without the draft.
    first.drafts.addPendingChannelSend(CHANNEL, pending(ID_A, 'hi', 100));
    await closePage(first);

    const { drafts } = await openPage();
    expect(drafts.getPendingChannelSend(CHANNEL, ID_A)).toMatchObject({ status: 'failed', draft });
    drafts.retryPendingChannelSend(CHANNEL, ID_A);
    expect(drafts.getPendingChannelSend(CHANNEL, ID_A)).toMatchObject({ status: 'pending', draft });
  });

  it('does not take another text under a scheduled key for the send (UL-1051)', async () => {
    const { drafts } = await openPage();
    const draft = { text: 'hi', mentions: [] };
    const seen = (body: string) => {
      drafts.confirmFromFeed(CHANNEL, { clientMsgId: ID_A.toLowerCase(), body } as MessageResponse);
      return drafts.getPendingChannelSend(CHANNEL, ID_A);
    };
    drafts.addPendingChannelSend(CHANNEL, { ...pending(ID_A, 'hi', 100), draft });
    expect(seen('changed')).toMatchObject({ body: 'hi', status: 'pending' });
    expect(seen('hi')).toBeUndefined();
    // Any other send is known by its key alone: the message may have been edited since.
    drafts.addPendingChannelSend(CHANNEL, pending(ID_A, 'hi', 100));
    expect(seen('changed')).toBeUndefined();
  });

  describe('a leave of the channel (UL-1021)', () => {
    const THREAD = `thread:${ID_C}`;
    const failure = { retryable: true, reason: 'offline' } as const;

    it('takes the stored copies too, also of a reply whose thread was not opened since', async () => {
      const first = await openPage();
      first.drafts.noteThreadChannel(THREAD, CHANNEL.toUpperCase());
      first.drafts.addPendingChannelSend(THREAD, pending(ID_A, 'a reply', 100));
      first.drafts.addPendingChannelSend(CHANNEL, pending(ID_B, 'hello', 200));
      first.drafts.failPendingChannelSend(CHANNEL, ID_B, failure);
      first.drafts.addPendingChannelSend(OTHER_CHANNEL, pending(ID_C, 'elsewhere', 300));
      await closePage(first);

      const second = await openPage();
      const { deleteUnsent } = await import('./unsent');
      expect(Object.keys(second.drafts.composerDraftsStore.getState().pendingSends)).toHaveLength(
        3,
      );
      deleteUnsent(CHANNEL);
      expect(bodies(await second.api.readStoredSends())).toEqual(['elsewhere']);
      expect(second.drafts.getPendingChannelSend(THREAD, ID_A)).toBeUndefined();
      await closePage(second);

      const third = await openPage();
      expect(third.drafts.getPendingChannelSend(CHANNEL, ID_B)).toBeUndefined();
      expect(third.drafts.getPendingChannelSend(OTHER_CHANNEL, ID_C)).toBeDefined();
    });

    it('leaves the message of another open tab to that tab', async () => {
      const other = await openPage();
      other.drafts.addPendingChannelSend(CHANNEL, pending(ID_A, 'of the other tab', 100));
      await other.api.readStoredSends();
      stubLiveTabs([other.api.OUTBOX_TAB_ID]);
      const mine = await openPage();
      const { deleteUnsent } = await import('./unsent');
      mine.drafts.addPendingChannelSend(CHANNEL, pending(ID_B, 'mine', 200));
      deleteUnsent(CHANNEL);
      expect(bodies(await mine.api.readStoredSends())).toEqual(['of the other tab']);
    });

    describe('while the stored sends are still being read', () => {
      /** Storage has a message, a reply of the channel, and a message of another one. */
      async function stored() {
        const first = await openPage();
        first.drafts.noteThreadChannel(THREAD, CHANNEL);
        first.drafts.addPendingChannelSend(THREAD, pending(ID_A, 'a reply', 100));
        first.drafts.addPendingChannelSend(CHANNEL, pending(ID_B, 'hello', 200));
        first.drafts.addPendingChannelSend(OTHER_CHANNEL, pending(ID_C, 'elsewhere', 300));
        await closePage(first);
      }

      /** A page whose restore waits for the list of open tabs until `finish`. */
      async function openSlowly(liveTabs: readonly string[] = []) {
        const page = await loadPage();
        const unsent = await import('./unsent');
        let answer: () => void = () => undefined;
        const asked = new Promise<void>((resolve) => {
          answer = resolve;
        });
        Object.defineProperty(navigator, 'locks', {
          configurable: true,
          value: {
            request: () => new Promise(() => undefined),
            query: () => asked.then(() => ({ held: liveTabs.map(lockOf), pending: [] })),
          },
        });
        const restore = page.drafts.restorePendingSends(USER);
        const finish = async () => {
          answer();
          await restore;
        };
        const shown = () =>
          bodies(
            Object.values(page.drafts.composerDraftsStore.getState().pendingSends)
              .flat()
              .map((row) => ({ row })),
          );
        return { ...page, ...unsent, finish, shown };
      }

      it('drops them, also a reply, and does not bring them back later', async () => {
        await stored();
        const page = await openSlowly();
        page.deleteUnsent(CHANNEL.toUpperCase());
        await page.finish();
        expect(page.shown()).toEqual(['elsewhere']);
        expect(bodies(await page.api.readStoredSends())).toEqual(['elsewhere']);
      });

      it('does so too when the leave ends while they are being taken over', async () => {
        await stored();
        const page = await openSlowly();
        const put = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementationOnce(function (
          this: IDBObjectStore,
          ...args
        ) {
          page.deleteUnsent(CHANNEL);
          return this.put(...args);
        });
        await page.finish();
        expect(put).toHaveBeenCalled();
        expect(page.shown()).toEqual(['elsewhere']);
        expect(bodies(await page.api.readStoredSends())).toEqual(['elsewhere']);
      });

      it('brings them all back when nothing was left, and the warning counts them', async () => {
        await stored();
        const page = await openSlowly();
        const { renderHook, act } = await import('@testing-library/react');
        const { result } = renderHook(() => page.useUnsent(CHANNEL));
        expect(result.current.messages).toBe(0);
        await act(page.finish);
        expect(result.current.messages).toBe(2);
        expect(page.shown()).toEqual(['a reply', 'elsewhere', 'hello']);
      });

      it('keeps what is sent after a return to the channel', async () => {
        await stored();
        const page = await openSlowly();
        page.deleteUnsent(CHANNEL);
        const key = OTHER_CHANNEL;
        page.drafts.addPendingChannelSend(CHANNEL, pending(key, 'after the return', 400));
        // Under the key of a deleted one.
        page.drafts.addPendingChannelSend(CHANNEL, pending(ID_B, 'again', 500));
        await page.finish();
        const kept = ['after the return', 'again', 'elsewhere'];
        expect(page.shown()).toEqual(kept);
        expect(bodies(await page.api.readStoredSends())).toEqual(kept);
      });

      it('keeps what a tab closed since had sent after a return', async () => {
        const page = await loadPage();
        const { deleteUnsent } = await import('./unsent');
        deleteUnsent(CHANNEL);
        const other = await openPage();
        const later = Date.now() + 1000;
        other.drafts.addPendingChannelSend(CHANNEL, pending(ID_A, 'after the return', later));
        await closePage(other);
        await page.drafts.restorePendingSends(USER);
        expect(page.drafts.hasPendingChannelSend(CHANNEL, ID_A)).toBe(true);
      });

      it('leaves the message of another open tab to that tab', async () => {
        const other = await openPage();
        other.drafts.addPendingChannelSend(CHANNEL, pending(ID_A, 'of the other tab', 100));
        await other.api.readStoredSends();
        const page = await openSlowly([other.api.OUTBOX_TAB_ID]);
        page.deleteUnsent(CHANNEL);
        await page.finish();
        expect(page.shown()).toEqual([]);
        expect(await page.api.readStoredSends()).toEqual([
          expect.objectContaining({ tabId: other.api.OUTBOX_TAB_ID }),
        ]);
      });

      it('forgets the leave with the session', async () => {
        await stored();
        const page = await openSlowly();
        page.api.sessionStore.setState({ accessToken: tokenOf(USER) });
        page.deleteUnsent(CHANNEL);
        page.api.sessionStore.setState({ accessToken: undefined });
        await page.finish();
        await page.drafts.restorePendingSends(USER);
        expect(page.shown()).toEqual(['a reply', 'elsewhere', 'hello']);
      });

      it.each(Array.from({ length: 40 }, (_, seed) => seed + 1))(
        'any order of a leave, a return, sends and the restore (seed %i)',
        async (seed) => {
          const random = chance(seed);
          await stored();
          const page = await openSlowly();
          const expected = new Set(['a reply', 'hello', 'elsewhere']);
          let sent = 0;
          let finished: Promise<void> | undefined;
          const steps: (() => unknown)[] = [
            () => {
              page.deleteUnsent(CHANNEL);
              for (const body of expected) if (body !== 'elsewhere') expected.delete(body);
            },
            () => {
              sent += 1;
              const body = `new ${String(sent)}`;
              const key = `0190f5a2-7c1e-7b3a-9f4d-1${String(sent).padStart(11, '0')}`;
              page.drafts.addPendingChannelSend(CHANNEL, pending(key, body, Date.now()));
              expected.add(body);
            },
            () => {
              finished ??= page.finish();
            },
            // Lets storage go on by some steps.
            async () => {
              for (let turn = random() * 6; turn > 0; turn -= 1) {
                await new Promise((resolve) => setTimeout(resolve, 0));
              }
            },
          ];
          for (let step = 0; step < 12; step += 1) await steps[Math.floor(random() * 4)]?.();
          await (finished ?? page.finish());
          expect(page.shown()).toEqual([...expected].sort());
          expect(bodies(await page.api.readStoredSends())).toEqual([...expected].sort());
        },
      );
    });
  });

  it('drops a send from storage once it is confirmed or removed by the user', async () => {
    const first = await openPage();
    first.drafts.addPendingChannelSend(CHANNEL, pending(ID_A, 'confirmed', 100));
    first.drafts.addPendingChannelSend(CHANNEL, pending(ID_B, 'removed', 200));
    first.drafts.addPendingChannelSend(CHANNEL, pending(ID_C, 'kept', 300));
    first.drafts.failPendingChannelSend(CHANNEL, ID_B, { retryable: false, reason: 'rejected' });
    // The server stores keys lower-cased: the confirmation may come back in another case.
    first.drafts.confirmPendingChannelSend(CHANNEL, ID_A.toLowerCase());
    first.drafts.removePendingChannelSend(CHANNEL, ID_B);

    expect(bodies(await first.api.readStoredSends())).toEqual(['kept']);
    await closePage(first);

    const second = await openPage();
    expect(second.drafts.getPendingChannelSend(CHANNEL, ID_A)).toBeUndefined();
    expect(second.drafts.getPendingChannelSend(CHANNEL, ID_B)).toBeUndefined();
    expect(second.drafts.getPendingChannelSend(CHANNEL, ID_C)?.body).toBe('kept');
  });

  it.each([
    ['drops the sends of the account that leaves, and no others,', tokenOf(USER), ['theirs']],
    ['empties storage, when the token names nobody,', 'token', []],
  ])('%s on sign-out from a page that never opened a channel', async (_name, accessToken, left) => {
    const theirs = await openPage(OTHER_USER);
    theirs.drafts.addPendingChannelSend(CHANNEL, pending(ID_B, 'theirs', 50));
    await closePage(theirs);
    const first = await openPage();
    // A damaged record that names no account may be anybody's: it goes with the first sign-out.
    const nameless = { clientMsgId: ID_C, channelId: CHANNEL, row: null };
    await first.api.saveStoredSend(nameless as unknown as StoredSend);
    first.drafts.addPendingChannelSend(CHANNEL, pending(ID_A, 'before sign-out', 100));
    await closePage(first);

    vi.resetModules();
    const api = await import('@/shared/api');
    pages.push({ api, drafts: first.drafts });
    api.sessionStore.setState({ accessToken });
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json({}));
    await api.signOut();

    expect(bodies(await api.readStoredSends())).toEqual(left);
    expect(await countRecords()).toBe(left.length);
    api.clearSignedOutFlag();
  });

  it('never shows one account the sends of another, and keeps them for their owner', async () => {
    const first = await openPage(OTHER_USER);
    first.drafts.addPendingChannelSend(CHANNEL, pending(ID_A, 'not yours', 100));
    await closePage(first);
    stubLiveTabs([]);

    const second = await openPage(USER);
    expect(second.drafts.getPendingChannelSend(CHANNEL, ID_A)).toBeUndefined();
    expect(bodies(await second.api.readStoredSends())).toEqual(['not yours']);
    await closePage(second);

    const third = await openPage(OTHER_USER);
    expect(third.drafts.getPendingChannelSend(CHANNEL, ID_A)?.body).toBe('not yours');
  });

  it('leaves every stored send alone when another account takes the session over (UL-804)', async () => {
    const { drafts, api } = await openPage();
    // An earlier sign-out test leaves its marker in this browser.
    api.clearSignedOutFlag();
    api.sessionStore.setState({ accessToken: tokenOf(USER), restoreStatus: 'done' });
    drafts.addPendingChannelSend(CHANNEL, pending(ID_A, 'in flight', 100));
    drafts.addPendingChannelSend(CHANNEL, pending(ID_B, 'failed', 200));
    drafts.failPendingChannelSend(CHANNEL, ID_B, { retryable: true, reason: 'offline' });
    const stored = { channelId: CHANNEL, row: pending(ID_C, 'neighbour', 300) };
    await api.saveStoredSend({ ...stored, clientMsgId: 'other', userId: OTHER_USER });
    await api.saveStoredSend({ ...stored, clientMsgId: 'third', userId: THIRD_USER });
    const before = await api.readStoredSends();
    expect(before).toHaveLength(4);

    const leave = vi.fn();
    vi.stubGlobal('location', { replace: leave, pathname: '/workspaces' });
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      Response.json({ accessToken: tokenOf(OTHER_USER) }),
    );
    await api.refreshAccessToken();
    // The answer of a send that was in flight finds nothing to change either.
    drafts.failPendingChannelSend(CHANNEL, ID_A, { retryable: false, reason: 'rejected' });
    drafts.confirmPendingChannelSend(CHANNEL, ID_A);

    expect(leave).toHaveBeenCalledTimes(1);
    expect(drafts.getPendingChannelSend(CHANNEL, ID_A)).toBeUndefined();
    const after = await api.readStoredSends();
    // Only the sends this page has shown are free for another tab of their account.
    const freed = (send: StoredSend) =>
      send.userId === USER ? { ...send, releasedBy: api.OUTBOX_TAB_ID } : send;
    expect(after).toEqual(before.map(freed));
  });

  it('leaves the sends of a page that is still open to that page', async () => {
    const first = await openPage();
    first.drafts.addPendingChannelSend(CHANNEL, pending(ID_A, 'still sending', 100));
    await first.api.readStoredSends();
    stubLiveTabs([first.api.OUTBOX_TAB_ID]);

    const second = await openPage();
    expect(second.drafts.getPendingChannelSend(CHANNEL, ID_A)).toBeUndefined();
    // Nor is the open page's record rewritten as interrupted.
    const [stored] = await second.api.readStoredSends();
    expect(stored?.row).toMatchObject({ status: 'pending' });
    expect(stored?.tabId).toBe(first.api.OUTBOX_TAB_ID);
  });

  describe('of another user whose tab is still open (UL-808)', () => {
    it('keeps them in storage, shows them to nobody else, and gives them back later', async () => {
      const theirs = await openPage(OTHER_USER);
      theirs.drafts.addPendingChannelSend(CHANNEL, pending(ID_A, 'theirs', 100));
      theirs.drafts.failPendingChannelSend(CHANNEL, ID_A, { retryable: true, reason: 'offline' });
      const before = await theirs.api.readStoredSends();
      stubLiveTabs([theirs.api.OUTBOX_TAB_ID]);

      const mine = await openPage(USER);
      expect(mine.drafts.getPendingChannelSend(CHANNEL, ID_A)).toBeUndefined();
      expect(await mine.api.readStoredSends()).toEqual(before);

      await closePage(theirs);
      stubLiveTabs([]);
      const reloaded = await openPage(OTHER_USER);
      expect(reloaded.drafts.getPendingChannelSend(CHANNEL, ID_A)?.body).toBe('theirs');
    });

    it('also keeps those an earlier page of that tab had written', async () => {
      const closed = await openPage(OTHER_USER);
      closed.drafts.addPendingChannelSend(CHANNEL, pending(ID_A, 'restored', 100));
      await closePage(closed);
      const theirs = await openPage(OTHER_USER);
      expect(theirs.drafts.getPendingChannelSend(CHANNEL, ID_A)?.body).toBe('restored');
      await theirs.api.readStoredSends();
      stubLiveTabs([theirs.api.OUTBOX_TAB_ID]);

      const mine = await openPage(USER);
      expect(bodies(await mine.api.readStoredSends())).toEqual(['restored']);
    });

    it('also keeps them once no open tab holds them (UL-837)', async () => {
      const theirs = await openPage(OTHER_USER);
      theirs.drafts.addPendingChannelSend(CHANNEL, pending(ID_A, 'theirs', 100));
      await theirs.api.readStoredSends();
      stubLiveTabs([theirs.api.OUTBOX_TAB_ID]);
      const mine = await openPage(USER);
      await closePage(theirs);
      stubLiveTabs([mine.api.OUTBOX_TAB_ID]);

      const next = await openPage(USER);
      expect(next.drafts.hasPendingChannelSend(CHANNEL, ID_A)).toBe(false);
      expect(bodies(await next.api.readStoredSends())).toEqual(['theirs']);
    });

    it.each([
      ['with', true],
      ['without', false],
    ])(
      'gives back what the previous user of this page left, %s Web Locks (UL-837)',
      async (_name, hasLocks) => {
        const { drafts, api } = await loadPage();
        if (hasLocks) stubLiveTabs([api.OUTBOX_TAB_ID], { grant: true });
        const signIn = async (userId: string) => {
          api.sessionStore.setState({ accessToken: tokenOf(userId), signedOut: false });
          await drafts.restorePendingSends(userId);
        };
        await signIn(OTHER_USER);
        drafts.addPendingChannelSend(CHANNEL, pending(ID_A, 'theirs', 100));
        // Their session expires, and somebody else signs in, writes and signs out.
        api.sessionStore.setState({ accessToken: undefined });
        await signIn(USER);
        expect(drafts.getPendingChannelSend(CHANNEL, ID_A)).toBeUndefined();
        drafts.addPendingChannelSend(CHANNEL, pending(ID_B, 'mine', 200));
        vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json({}));
        await api.signOut();
        api.clearSignedOutFlag();
        expect(bodies(await api.readStoredSends())).toEqual(['theirs']);

        await signIn(OTHER_USER);
        expect(drafts.getPendingChannelSend(CHANNEL, ID_A)?.body).toBe('theirs');
        expect(drafts.getPendingChannelSend(CHANNEL, ID_B)).toBeUndefined();
      },
    );

    it('neither brings back a copy deleted meanwhile nor deletes one taken over', async () => {
      const closed = await openPage(OTHER_USER);
      closed.drafts.addPendingChannelSend(CHANNEL, pending(ID_A, 'theirs', 100));
      const [old] = await closed.api.readStoredSends();
      if (!old) throw new Error('nothing was stored');
      await closePage(closed);

      const theirs = await openPage(OTHER_USER);
      await theirs.api.deleteAbandonedSend(old);
      expect(bodies(await theirs.api.readStoredSends())).toEqual(['theirs']);
      await theirs.api.deleteStoredSend(old.clientMsgId);
      await theirs.api.claimStoredSend(old);
      expect(await theirs.api.readStoredSends()).toEqual([]);
    });
  });

  describe('when storage fails for a while (UL-808)', () => {
    const failure = { retryable: true, reason: 'offline' as const };

    it.each([
      ['there are no Web Locks', () => undefined],
      ['the locks cannot be read', stubNoAnswer],
      [
        'the locks list nobody',
        () => {
          stubLiveTabs([]);
        },
      ],
    ])('outlives another account in a second tab when %s', async (_name, stub) => {
      stub();
      const theirs = await openPage(OTHER_USER);
      theirs.drafts.addPendingChannelSend(CHANNEL, pending(ID_A, 'theirs', 100));
      theirs.drafts.failPendingChannelSend(CHANNEL, ID_A, failure);
      await theirs.api.readStoredSends();
      const mine = await openPage(USER);
      expect(mine.drafts.hasPendingChannelSend(CHANNEL, ID_A)).toBe(false);
      expect(bodies(await mine.api.readStoredSends())).toEqual(['theirs']);

      theirs.drafts.retryPendingChannelSend(CHANNEL, ID_A);
      theirs.drafts.failPendingChannelSend(CHANNEL, ID_A, failure);
      await closePage(theirs);
      await closePage(mine);
      const reloaded = await openPage(OTHER_USER);
      expect(reloaded.drafts.getPendingChannelSend(CHANNEL, ID_A)?.body).toBe('theirs');
      await reloaded.api.clearStoredSends();
      expect(await reloaded.api.readStoredSends()).toEqual([]);
    });

    it('writes a message again that the browser dropped under the open page', async () => {
      const first = await openPage();
      stubLiveTabs([first.api.OUTBOX_TAB_ID]);
      first.drafts.addPendingChannelSend(CHANNEL, pending(ID_A, 'unsent', 100));
      first.drafts.failPendingChannelSend(CHANNEL, ID_A, failure);
      await first.api.clearStoredSends();
      first.drafts.retryPendingChannelSend(CHANNEL, ID_A);
      first.drafts.failPendingChannelSend(CHANNEL, ID_A, failure);
      await closePage(first);
      stubLiveTabs([]);
      const second = await openPage();
      expect(second.drafts.getPendingChannelSend(CHANNEL, ID_A)?.body).toBe('unsent');
    });

    it.each([
      ['signs out', true, []],
      ['expires', undefined, ['unsent']],
    ])(
      'a change still on its way when the session %s finds its copy gone',
      async (_name, signedOut, left) => {
        const { drafts, api } = await openPage();
        api.sessionStore.setState({ accessToken: 'token', signedOut: false });
        await drafts.restorePendingSends(USER);
        drafts.addPendingChannelSend(CHANNEL, pending(ID_A, 'unsent', 100));
        const emptied = api.clearStoredSends();
        drafts.failPendingChannelSend(CHANNEL, ID_A, failure);
        api.sessionStore.setState({ accessToken: undefined, ...(signedOut && { signedOut }) });
        await emptied;
        expect(bodies(await api.readStoredSends())).toEqual(left);
      },
    );

    it('a change on its way does not bring back a message hidden meanwhile', async () => {
      const { drafts, api } = await openPage();
      drafts.addPendingChannelSend(CHANNEL, pending(ID_A, 'unsent', 100));
      await api.clearStoredSends();
      drafts.failPendingChannelSend(CHANNEL, ID_A, failure);
      // Even the delete that follows does not get through.
      vi.spyOn(IDBObjectStore.prototype, 'delete').mockImplementation(() => undefined as never);
      drafts.removePendingChannelSend(CHANNEL, ID_A);
      expect(await api.readStoredSends()).toEqual([]);
    });

    it('saves a message with its next change until that succeeds', async () => {
      const { drafts, api } = await openPage();
      const full = refuseWrites();
      drafts.addPendingChannelSend(CHANNEL, pending(ID_A, 'unsent', 100));
      await api.readStoredSends();
      drafts.failPendingChannelSend(CHANNEL, ID_A, failure);
      await vi.waitFor(() => {
        expect(full).toHaveBeenCalledTimes(2);
      });
      await api.readStoredSends();
      full.mockRestore();
      drafts.retryPendingChannelSend(CHANNEL, ID_A);
      await vi.waitFor(async () => {
        const [stored] = await api.readStoredSends();
        expect(stored?.row).toMatchObject({ body: 'unsent', status: 'pending' });
      });
    });

    it.each([
      ['a failed', true],
      ['a successful', false],
    ])('a change during %s first save is stored, the last one wins', async (_name, fails) => {
      const { drafts, api } = await openPage();
      if (fails) refuseWrites({ once: true });
      drafts.addPendingChannelSend(CHANNEL, pending(ID_A, 'unsent', 100));
      drafts.failPendingChannelSend(CHANNEL, ID_A, failure);
      drafts.retryPendingChannelSend(CHANNEL, ID_A);
      drafts.failPendingChannelSend(CHANNEL, ID_A, { ...failure, reason: 'rejected' });
      await vi.waitFor(async () => {
        const [stored] = await api.readStoredSends();
        expect(stored?.row).toMatchObject({ status: 'failed', failure: { reason: 'rejected' } });
      });
    });

    type End = (page: Page) => void | Promise<void>;
    const ends: [string, End][] = [
      [
        'a confirmation',
        ({ drafts }) => {
          drafts.confirmPendingChannelSend(CHANNEL, ID_A);
        },
      ],
      [
        'Hide',
        ({ drafts }) => {
          drafts.removePendingChannelSend(CHANNEL, ID_A);
        },
      ],
      [
        'a sign-out',
        ({ api }) => {
          api.sessionStore.setState({ accessToken: tokenOf(USER) });
          // The server answers only after storage has: until then the session is still here.
          vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
            for (let turn = 0; turn < 5; turn += 1) await api.readStoredSends();
            return Response.json({});
          });
          return api.signOut();
        },
      ],
    ];
    it.each(
      ends.flatMap(([name, end]) => [true, false].map((fails) => [name, fails, end] as const)),
    )(
      '%s during the first save (failing: %s) leaves nothing in storage',
      async (_name, fails, end) => {
        const page = await openPage();
        if (fails) refuseWrites({ once: true });
        page.drafts.addPendingChannelSend(CHANNEL, pending(ID_A, 'unsent', 100));
        page.drafts.failPendingChannelSend(CHANNEL, ID_A, failure);
        const ended = end(page);
        // An answer that comes while the sign-out is still under way.
        page.drafts.failPendingChannelSend(CHANNEL, ID_A, { ...failure, reason: 'rejected' });
        page.drafts.retryPendingChannelSend(CHANNEL, ID_A);
        await ended;
        for (let turn = 0; turn < 5; turn += 1) await page.api.readStoredSends();
        expect(await page.api.readStoredSends()).toEqual([]);
        page.api.clearSignedOutFlag();
      },
    );

    it.each(['Retry', 'Hide', 'a confirmation'])(
      'shows a message whose copy can be read but not taken over; then %s',
      async (next) => {
        const closed = await openPage();
        closed.drafts.addPendingChannelSend(CHANNEL, pending(ID_A, 'unsent', 100));
        const before = await closed.api.readStoredSends();
        await closePage(closed);
        const full = refuseWrites();
        const { drafts, api } = await openPage();
        expect(full).toHaveBeenCalled();
        expect(drafts.getPendingChannelSend(CHANNEL, ID_A)?.body).toBe('unsent');
        expect(await api.readStoredSends()).toEqual(before);
        // A deletion needs no write first. A change takes the copy over once storage works again.
        if (next === 'Retry') full.mockRestore();
        if (next === 'Hide') drafts.removePendingChannelSend(CHANNEL, ID_A);
        else if (next === 'a confirmation') drafts.confirmPendingChannelSend(CHANNEL, ID_A);
        else drafts.retryPendingChannelSend(CHANNEL, ID_A);
        const after = await api.readStoredSends();
        expect(after.map(({ tabId }) => tabId)).toEqual(
          next === 'Retry' ? [api.OUTBOX_TAB_ID] : [],
        );
      },
    );

    it('Hide of such a message leaves a copy that another tab has taken meanwhile', async () => {
      const closed = await openPage();
      closed.drafts.addPendingChannelSend(CHANNEL, pending(ID_A, 'unsent', 100));
      await closePage(closed);
      const full = refuseWrites();
      const { drafts } = await openPage();
      full.mockRestore();
      const other = await openPage();
      expect(other.drafts.hasPendingChannelSend(CHANNEL, ID_A)).toBe(true);
      drafts.removePendingChannelSend(CHANNEL, ID_A);
      const stored = await other.api.readStoredSends();
      expect(stored.map(({ tabId }) => tabId)).toEqual([other.api.OUTBOX_TAB_ID]);
    });
  });

  describe('when something happens between reading a message and taking it over (UL-808)', () => {
    const failure = { retryable: true, reason: 'offline' as const };

    /** Runs `meanwhile` once, when the page that restores has read the records. */
    function inTheGap(meanwhile: () => unknown): void {
      let left = 1;
      const query = async () => {
        if (left-- > 0) await meanwhile();
        return { held: pages.map(({ api }) => lockOf(api.OUTBOX_TAB_ID)), pending: [] };
      };
      Object.defineProperty(navigator, 'locks', {
        configurable: true,
        value: { request: (...args: unknown[]) => (args.at(-1) as () => unknown)(), query },
      });
    }

    /** Leaves one unsent message of a closed page in storage. */
    async function leaveOne(): Promise<void> {
      const closed = await openPage();
      closed.drafts.addPendingChannelSend(CHANNEL, pending(ID_A, 'unsent', 100));
      closed.drafts.failPendingChannelSend(CHANNEL, ID_A, failure);
      await closePage(closed);
      pages = [];
    }

    it.each(['another account opens a channel', 'the storage is emptied'])(
      'shows the message when %s, and stores it with its next change',
      async (what) => {
        await leaveOne();
        const mine = await loadPage();
        const theirs = await loadPage();
        inTheGap(async () => {
          if (what === 'the storage is emptied') await theirs.api.clearStoredSends();
          else await theirs.drafts.restorePendingSends(OTHER_USER);
          const left = what === 'the storage is emptied' ? [] : ['unsent'];
          expect(bodies(await theirs.api.readStoredSends())).toEqual(left);
        });
        await mine.drafts.restorePendingSends(USER);
        expect(mine.drafts.getPendingChannelSend(CHANNEL, ID_A)?.body).toBe('unsent');
        expect(theirs.drafts.hasPendingChannelSend(CHANNEL, ID_A)).toBe(false);

        mine.drafts.retryPendingChannelSend(CHANNEL, ID_A);
        const [stored] = await mine.api.readStoredSends();
        expect(stored).toMatchObject({ tabId: mine.api.OUTBOX_TAB_ID, row: { body: 'unsent' } });
      },
    );

    it.each([
      ['hidden', 'before'],
      ['hidden', 'during'],
      ['confirmed', 'before'],
      ['confirmed', 'during'],
      ['hidden and sent again', 'before'],
      ['hidden and sent again', 'during'],
    ])('a message %s here %s the taking over', async (what, when) => {
      await leaveOne();
      const { drafts, api } = await loadPage();
      drafts.addPendingChannelSend(CHANNEL, pending(ID_A, 'newer', 200));
      const settle = () => {
        if (what === 'confirmed') drafts.confirmPendingChannelSend(CHANNEL, ID_A);
        else drafts.removePendingChannelSend(CHANNEL, ID_A);
        if (what === 'hidden and sent again') {
          drafts.addPendingChannelSend(CHANNEL, pending(ID_A, 'again', 300));
        }
      };
      inTheGap(() => {
        if (when === 'before') settle();
        else {
          void (async () => {
            for (let turn = 0; turn < 30; turn += 1) await Promise.resolve();
            settle();
          })();
        }
      });
      await drafts.restorePendingSends(USER);
      const left = what === 'hidden and sent again' ? 'again' : undefined;
      expect(drafts.getPendingChannelSend(CHANNEL, ID_A)?.body).toBe(left);
      expect(bodies(await api.readStoredSends())).toEqual(left ? [left] : []);
    });

    it('remembers what was settled here only until the restore is done (UL-837)', async () => {
      await leaveOne();
      const { drafts } = await loadPage();
      const key = ID_A.toLowerCase();
      const add = vi.spyOn(Set.prototype, 'add');
      const setsWithKey = () =>
        add.mock.contexts.filter((_set, call) => add.mock.calls[call]?.[0] === key);
      drafts.addPendingChannelSend(CHANNEL, pending(ID_A, 'newer', 200));
      inTheGap(() => {
        drafts.removePendingChannelSend(CHANNEL, ID_A);
        expect(setsWithKey()).toHaveLength(1);
      });
      await drafts.restorePendingSends(USER);
      expect(drafts.hasPendingChannelSend(CHANNEL, ID_A)).toBe(false);
      expect((setsWithKey()[0] as Set<unknown>).size).toBe(0);

      drafts.addPendingChannelSend(CHANNEL, pending(ID_A, 'later', 300));
      add.mockClear();
      drafts.confirmPendingChannelSend(CHANNEL, ID_A);
      expect(setsWithKey()).toEqual([]);
    });

    it('forgets what was settled here when the session changes (UL-837)', async () => {
      await leaveOne();
      const { drafts, api } = await loadPage();
      api.sessionStore.setState({ accessToken: 'token' });
      // Hidden before the page knew who is signed in, so the stored copy is still there.
      drafts.addPendingChannelSend(CHANNEL, pending(ID_A, 'newer', 200));
      drafts.removePendingChannelSend(CHANNEL, ID_A);
      api.sessionStore.setState({ accessToken: undefined });
      inTheGap(() => undefined);
      await drafts.restorePendingSends(USER);
      expect(drafts.getPendingChannelSend(CHANNEL, ID_A)?.body).toBe('unsent');
    });

    it('does not show the message when the user signs out here', async () => {
      await leaveOne();
      const { drafts, api } = await loadPage();
      let answer: (response: Response) => void = () => undefined;
      vi.spyOn(globalThis, 'fetch').mockReturnValue(
        new Promise((resolve) => {
          answer = resolve;
        }),
      );
      let signedOut: Promise<void> | undefined;
      inTheGap(() => {
        void (async () => {
          for (let turn = 0; turn < 10; turn += 1) await Promise.resolve();
          signedOut = api.signOut();
        })();
      });
      await drafts.restorePendingSends(USER);
      expect(signedOut).toBeDefined();
      expect(drafts.hasPendingChannelSend(CHANNEL, ID_A)).toBe(false);
      answer(new Response(null, { status: 401 }));
      await signedOut;
      expect(drafts.hasPendingChannelSend(CHANNEL, ID_A)).toBe(false);
      expect(await api.readStoredSends()).toEqual([]);
      api.clearSignedOutFlag();
    });

    it('a message settled in another tab keeps its key, so a Retry sends no second one', async () => {
      await leaveOne();
      const mine = await loadPage();
      const other = await loadPage();
      inTheGap(async () => {
        await other.drafts.restorePendingSends(USER);
        other.drafts.confirmPendingChannelSend(CHANNEL, ID_A);
        expect(await other.api.readStoredSends()).toEqual([]);
      });
      await mine.drafts.restorePendingSends(USER);
      expect(mine.drafts.retryPendingChannelSend(CHANNEL, ID_A)).toBe(true);
      const row = mine.drafts.getPendingChannelSend(CHANNEL, ID_A);
      expect(row?.clientMsgId).toBe(ID_A);
      // The server answers with the message it has.
      mine.drafts.confirmPendingChannelSend(CHANNEL, ID_A);
      expect(await mine.api.readStoredSends()).toEqual([]);
    });
  });

  describe('in two tabs of one user that open at once (UL-808)', () => {
    /** Both read what a closed tab left before either has taken it. */
    async function openTwo() {
      const closed = await openPage();
      closed.drafts.addPendingChannelSend(CHANNEL, pending(ID_A, 'unsent', 100));
      closed.drafts.failPendingChannelSend(CHANNEL, ID_A, { retryable: true, reason: 'offline' });
      await closePage(closed);
      const tabs = [await loadPage(), await loadPage()] as const;
      stubLiveTabs(tabs.map(({ api }) => api.OUTBOX_TAB_ID));
      await Promise.all(tabs.map(({ drafts }) => drafts.restorePendingSends(USER)));
      const shows = ({ drafts }: Page) => drafts.hasPendingChannelSend(CHANNEL, ID_A);
      const [one, two] = tabs;
      return shows(one) ? { winner: one, loser: two, shows } : { winner: two, loser: one, shows };
    }

    it('shows the message in one of them, and the other can neither hide nor retry it', async () => {
      const { winner, loser, shows } = await openTwo();
      expect([shows(winner), shows(loser)]).toEqual([true, false]);
      loser.drafts.removePendingChannelSend(CHANNEL, ID_A);
      expect(loser.drafts.retryPendingChannelSend(CHANNEL, ID_A)).toBe(false);
      const [stored] = await loser.api.readStoredSends();
      expect(stored?.tabId).toBe(winner.api.OUTBOX_TAB_ID);

      await closePage(winner);
      stubLiveTabs([loser.api.OUTBOX_TAB_ID]);
      expect(shows(await openPage())).toBe(true);
    });

    it('a tab changes or removes only a copy it holds', async () => {
      const { winner, loser } = await openTwo();
      const [before] = await winner.api.readStoredSends();
      const key = ID_A.toLowerCase();
      const row = pending(ID_A, 'other', 1);
      await loser.api.saveStoredSend({ clientMsgId: key, channelId: CHANNEL, userId: USER, row });
      await loser.api.deleteHeldSend(key);
      expect(await winner.api.readStoredSends()).toEqual([before]);

      // Without Web Locks a tab takes the copy of an open one, which still shows the message.
      stubLiveTabs([]);
      const taker = await openPage();
      winner.drafts.retryPendingChannelSend(CHANNEL, ID_A);
      winner.drafts.removePendingChannelSend(CHANNEL, ID_A);
      const [taken] = await taker.api.readStoredSends();
      expect(taken).toEqual({ ...before, tabId: taker.api.OUTBOX_TAB_ID });
    });

    it('a confirmed message leaves storage whichever tab holds the copy', async () => {
      const { winner } = await openTwo();
      stubLiveTabs([]);
      const taker = await openPage();
      winner.drafts.confirmPendingChannelSend(CHANNEL, ID_A);
      expect(await taker.api.readStoredSends()).toEqual([]);
    });

    it('a tab that closes between taking a message and showing it loses nothing', async () => {
      const closed = await openPage();
      closed.drafts.addPendingChannelSend(CHANNEL, pending(ID_A, 'unsent', 100));
      const [stored] = await closed.api.readStoredSends();
      if (!stored) throw new Error('nothing was stored');
      await closePage(closed);
      const dying = await loadPage();
      expect(await dying.api.claimStoredSend(stored)).toBeTruthy();
      expect(await dying.api.claimStoredSend(stored)).toBe(false);
      await closePage(dying);
      stubLiveTabs([]);
      const next = await openPage();
      expect(next.drafts.getPendingChannelSend(CHANNEL, ID_A)?.body).toBe('unsent');
    });

    it('a session that ends while a message is being taken over does not show it', async () => {
      const closed = await openPage();
      closed.drafts.addPendingChannelSend(CHANNEL, pending(ID_A, 'unsent', 100));
      await closePage(closed);
      const { drafts, api } = await loadPage();
      const endSession = async () => {
        // The claim has been asked for by then; its answer takes longer than these.
        for (let turn = 0; turn < 30; turn += 1) await Promise.resolve();
        api.sessionStore.setState({ accessToken: 'token' });
        api.sessionStore.setState({ accessToken: undefined });
      };
      const query = () => {
        void endSession();
        return Promise.resolve({ held: [], pending: [] });
      };
      Object.defineProperty(navigator, 'locks', {
        configurable: true,
        value: { request: () => new Promise(() => undefined), query },
      });
      await drafts.restorePendingSends(USER);
      expect(drafts.hasPendingChannelSend(CHANNEL, ID_A)).toBe(false);
      // This tab stays open, but another one of the same user can have the message.
      stubLiveTabs([api.OUTBOX_TAB_ID]);
      const other = await openPage();
      expect(other.drafts.hasPendingChannelSend(CHANNEL, ID_A)).toBe(true);
    });

    it.each([
      ['restored', undefined],
      ['restored, then the user signed out in a tab of another account', true],
      ['written', undefined],
    ])(
      'an open tab whose session ended leaves a message it had %s to another tab (UL-837)',
      async (how, signedOut) => {
        const { drafts, api } = await openPage();
        drafts.addPendingChannelSend(CHANNEL, pending(ID_A, 'unsent', 100));
        let holder: Page = { drafts, api };
        if (how !== 'written') {
          await closePage(holder);
          stubLiveTabs([]);
          holder = await openPage();
        }
        stubLiveTabs([holder.api.OUTBOX_TAB_ID]);
        expect(holder.drafts.hasPendingChannelSend(CHANNEL, ID_A)).toBe(true);
        holder.api.sessionStore.setState({ accessToken: 'token' });
        holder.api.sessionStore.setState({
          accessToken: undefined,
          ...(signedOut && { signedOut }),
        });
        expect(holder.drafts.hasPendingChannelSend(CHANNEL, ID_A)).toBe(false);
        // The late answer of the request that was under way changes nothing.
        holder.drafts.confirmPendingChannelSend(CHANNEL, ID_A);
        expect(bodies(await holder.api.readStoredSends())).toEqual(['unsent']);

        const other = await openPage();
        expect(other.drafts.getPendingChannelSend(CHANNEL, ID_A)?.body).toBe('unsent');
        stubLiveTabs([holder, other].map((page) => page.api.OUTBOX_TAB_ID));
        // Signing in again here does not take it from the tab that shows it now.
        await holder.drafts.restorePendingSends(USER);
        expect(holder.drafts.hasPendingChannelSend(CHANNEL, ID_A)).toBe(false);
      },
    );

    it.each(Array.from({ length: 25 }, (_, seed) => seed + 1))(
      'two accounts on one computer neither lose nor see each other messages, seed %i (UL-837)',
      async (seed) => {
        const random = chance(seed);
        const users = [USER, OTHER_USER];
        const userAt = () => users[Math.floor(random() * 2)] ?? USER;
        const unsent = new Map<string, string>();
        let tabs: (Page & { user?: string })[] = [];
        const showLive = () => {
          stubLiveTabs(tabs.map(({ api }) => api.OUTBOX_TAB_ID));
        };
        const signIn = async (tab: (typeof tabs)[number], user: string) => {
          tab.user = user;
          tab.api.sessionStore.setState({ accessToken: tokenOf(user), signedOut: false });
          await tab.drafts.restorePendingSends(user);
        };
        const openTab = async (user: string) => {
          const tab: (typeof tabs)[number] = await loadPage();
          tabs.push(tab);
          showLive();
          await signIn(tab, user);
        };
        const shown = (id: string) =>
          tabs.filter(({ drafts }) => drafts.hasPendingChannelSend(CHANNEL, id));
        await openTab(USER);
        for (let step = 0; step < 24; step += 1) {
          const tab = tabs[Math.floor(random() * tabs.length)];
          const dice = random();
          if (!tab || dice < 0.2) {
            if (tabs.length < 3) await openTab(userAt());
          } else if (tab.user === undefined) await signIn(tab, userAt());
          else if (dice < 0.55) {
            const id = `0190f5a2-7c1e-7b3a-9f4d-${String(step).padStart(12, '0')}`;
            tab.drafts.addPendingChannelSend(CHANNEL, pending(id, tab.user, step));
            unsent.set(id, tab.user);
            // Stored: a sign-out in the same instant may still keep the first copy from being made.
            await tab.api.readStoredSends();
          } else if (dice < 0.75) {
            // Expired, or replaced by another account: nobody pressed "Sign out".
            tab.user = undefined;
            tab.api.sessionStore.setState({ accessToken: undefined });
          } else if (dice < 0.85) {
            const leaving = tab.user;
            const cleared = tab.api.clearStoredSends(leaving);
            // The button ends the session of every tab of the browser.
            for (const each of tabs) {
              each.user = undefined;
              each.api.sessionStore.setState({ accessToken: undefined, signedOut: true });
            }
            await cleared;
            for (const [id, owner] of unsent) if (owner === leaving) unsent.delete(id);
          } else {
            await closePage(tab);
            tabs = tabs.filter((other) => other !== tab);
            showLive();
          }
          for (const [id, owner] of unsent) {
            const holders = shown(id);
            expect(holders.length).toBeLessThanOrEqual(1);
            expect(holders.every(({ user }) => user === owner)).toBe(true);
          }
        }
        for (const tab of tabs) await closePage(tab);
        tabs = [];
        for (const user of users) {
          await openTab(user);
          for (const [id, owner] of unsent) {
            const body = tabs.at(-1)?.drafts.getPendingChannelSend(CHANNEL, id)?.body;
            expect(body).toBe(owner === user ? owner : undefined);
          }
        }
      },
    );

    it('a page of the version before UL-837 does not delete a message an open tab let go of', async () => {
      const { drafts, api } = await openPage();
      stubLiveTabs([api.OUTBOX_TAB_ID]);
      drafts.addPendingChannelSend(CHANNEL, pending(ID_A, 'unsent', 100));
      api.sessionStore.setState({ accessToken: 'token' });
      api.sessionStore.setState({ accessToken: undefined });
      const old = await loadPage();
      // What its restore did for another account: delete what no open page holds.
      const live = await old.api.liveOutboxTabs();
      for (const send of await old.api.readStoredSends()) {
        if (!live?.has(send.tabId)) await old.api.deleteAbandonedSend(send);
      }
      const other = await openPage();
      expect(other.drafts.getPendingChannelSend(CHANNEL, ID_A)?.body).toBe('unsent');
    });

    it('a page of that version holds a copy it took over with the mark of its former page', async () => {
      const old = await openPage();
      const copy = { clientMsgId: ID_A.toLowerCase(), channelId: CHANNEL, userId: USER };
      // It keeps the fields it does not know.
      const marked = { ...copy, row: pending(ID_A, 'unsent', 100), releasedBy: 'former page' };
      await old.api.saveStoredSend(marked);
      stubLiveTabs([old.api.OUTBOX_TAB_ID]);
      const other = await openPage();
      expect(other.drafts.hasPendingChannelSend(CHANNEL, ID_A)).toBe(false);
    });

    it('shows a message whose tab, not known to be open, lets go of it during the restore', async () => {
      // No Web Locks. The copy changes after this page has read it and before it takes it over.
      const { drafts, api } = await openPage();
      drafts.addPendingChannelSend(CHANNEL, pending(ID_A, 'unsent', 100));
      const [read] = await api.readStoredSends();
      if (!read) throw new Error('nothing was stored');
      api.sessionStore.setState({ accessToken: 'token' });
      api.sessionStore.setState({ accessToken: undefined });
      const other = await loadPage();
      expect(await other.api.claimStoredSend(read)).toMatchObject({ row: { body: 'unsent' } });
    });

    it('a message its own tab has taken back is not taken by one that read it as free', async () => {
      const { drafts, api } = await openPage();
      drafts.addPendingChannelSend(CHANNEL, pending(ID_A, 'unsent', 100));
      api.sessionStore.setState({ accessToken: 'token' });
      api.sessionStore.setState({ accessToken: undefined });
      const [free] = await api.readStoredSends();
      if (!free) throw new Error('nothing was stored');
      await drafts.restorePendingSends(USER);
      expect(drafts.hasPendingChannelSend(CHANNEL, ID_A)).toBe(true);
      const other = await loadPage();
      expect(await other.api.claimStoredSend(free)).toBe(false);
      await other.api.deleteAbandonedSend(free);
      expect(bodies(await other.api.readStoredSends())).toEqual(['unsent']);
    });

    it('shows the message as its tab left it last, not as it was read before that', async () => {
      const { drafts, api } = await openPage();
      drafts.addPendingChannelSend(CHANNEL, pending(ID_A, 'unsent', 100));
      const endSession = () => {
        api.sessionStore.setState({ accessToken: 'token' });
        api.sessionStore.setState({ accessToken: undefined });
      };
      endSession();
      await api.readStoredSends();
      const other = await loadPage();
      // Between the read and the claim the first tab takes it back, tries again and lets go.
      const failure = { retryable: false, reason: 'rejected' } as const;
      const query = async () => {
        await drafts.restorePendingSends(USER);
        drafts.retryPendingChannelSend(CHANNEL, ID_A);
        drafts.failPendingChannelSend(CHANNEL, ID_A, failure);
        endSession();
        await api.readStoredSends();
        return { held: [lockOf(api.OUTBOX_TAB_ID)], pending: [] };
      };
      stubLiveTabs([api.OUTBOX_TAB_ID]);
      const locks = navigator.locks as unknown as { query: () => Promise<unknown> };
      const plain = locks.query;
      locks.query = () => {
        locks.query = plain;
        return query();
      };
      await other.drafts.restorePendingSends(USER);
      expect(other.drafts.getPendingChannelSend(CHANNEL, ID_A)).toMatchObject({
        status: 'failed',
        failure,
      });
    });

    it('a tab where a sign-in starts during the restore lets go of what it has just taken', async () => {
      const closed = await openPage();
      closed.drafts.addPendingChannelSend(CHANNEL, pending(ID_A, 'unsent', 100));
      await closePage(closed);
      const { drafts, api } = await loadPage();
      stubLiveTabs([api.OUTBOX_TAB_ID]);
      const restore = drafts.restorePendingSends(USER);
      // The session generation changes at once, the session itself only with the answer.
      void api.signIn({ email: 'a@users.invalid', password: 'password' });
      await restore;
      expect(drafts.hasPendingChannelSend(CHANNEL, ID_A)).toBe(false);

      const other = await openPage();
      expect(other.drafts.getPendingChannelSend(CHANNEL, ID_A)?.body).toBe('unsent');
      // Now it is the other tab's: a late release here does not free it.
      const taken = await other.api.readStoredSends();
      expect(taken[0]?.tabId).toBe(other.api.OUTBOX_TAB_ID);
      await api.releaseStoredSend(ID_A.toLowerCase());
      expect(await other.api.readStoredSends()).toEqual(taken);
    });

    it('the same user signing in again during that gets the message here', async () => {
      const closed = await openPage();
      closed.drafts.addPendingChannelSend(CHANNEL, pending(ID_A, 'unsent', 100));
      await closePage(closed);
      const { drafts, api } = await loadPage();
      let again: Promise<void> | undefined;
      const signInAgain = async () => {
        for (let turn = 0; turn < 30; turn += 1) await Promise.resolve();
        api.sessionStore.setState({ accessToken: 'token' });
        api.sessionStore.setState({ accessToken: undefined });
        stubLiveTabs([api.OUTBOX_TAB_ID]);
        again = drafts.restorePendingSends(USER);
      };
      const query = () => {
        void signInAgain();
        return Promise.resolve({ held: [], pending: [] });
      };
      Object.defineProperty(navigator, 'locks', {
        configurable: true,
        value: { request: () => new Promise(() => undefined), query },
      });
      await drafts.restorePendingSends(USER);
      await again;
      expect(drafts.hasPendingChannelSend(CHANNEL, ID_A)).toBe(true);
      const [stored] = await api.readStoredSends();
      expect(stored?.tabId).toBe(api.OUTBOX_TAB_ID);
    });

    it.each(Array.from({ length: 25 }, (_, seed) => seed + 1))(
      'never loses or doubles a message, seed %i',
      async (seed) => {
        const random = chance(seed);
        const ids = [ID_A, ID_B, ID_C].map((id) => id.toLowerCase());
        const unsent = new Set(ids);
        const closed = await openPage();
        for (const [at, id] of ids.entries()) {
          closed.drafts.addPendingChannelSend(CHANNEL, pending(id, id, at));
        }
        await closePage(closed);
        let tabs: Page[] = [];
        const openTabs = async (count: number) => {
          const opened: Page[] = [];
          for (let tab = 0; tab < count; tab += 1) opened.push(await loadPage());
          tabs = [...tabs, ...opened];
          stubLiveTabs(tabs.map(({ api }) => api.OUTBOX_TAB_ID));
          await Promise.all(opened.map(({ drafts }) => drafts.restorePendingSends(USER)));
        };
        const shown = (id: string) =>
          tabs.filter(({ drafts }) => drafts.hasPendingChannelSend(CHANNEL, id));
        await openTabs(2);
        for (let step = 0; step < 12; step += 1) {
          const id = ids[Math.floor(random() * ids.length)] ?? '';
          const tab = tabs[Math.floor(random() * tabs.length)];
          const dice = random();
          // Hide and Retry are pressed in any tab, also in one that does not show the message.
          const shows = tab?.drafts.hasPendingChannelSend(CHANNEL, id) === true;
          if (dice < 0.2) {
            tab?.drafts.removePendingChannelSend(CHANNEL, id);
            if (shows) unsent.delete(id);
          } else if (dice < 0.6) {
            if (tab?.drafts.retryPendingChannelSend(CHANNEL, id)) {
              if (random() < 0.3) {
                tab.drafts.confirmPendingChannelSend(CHANNEL, id);
                unsent.delete(id);
              } else if (random() < 0.7) {
                const failure = { retryable: true, reason: 'offline' as const };
                tab.drafts.failPendingChannelSend(CHANNEL, id, failure);
              }
            }
          } else if (dice < 0.8 && tab) {
            await closePage(tab);
            tabs = tabs.filter((other) => other !== tab);
            stubLiveTabs(tabs.map(({ api }) => api.OUTBOX_TAB_ID));
          } else if (tabs.length < 3) await openTabs(random() < 0.5 ? 1 : 2);
          for (const each of ids) {
            expect(shown(each).length).toBeLessThanOrEqual(unsent.has(each) ? 1 : 0);
          }
        }
        for (const tab of tabs) await closePage(tab);
        tabs = [];
        await openTabs(2);
        for (const id of ids) expect(shown(id)).toHaveLength(unsent.has(id) ? 1 : 0);
      },
    );
  });

  it('does not write restored sends back, so a delete made elsewhere meanwhile stays', async () => {
    const first = await openPage();
    first.drafts.addPendingChannelSend(CHANNEL, pending(ID_A, 'confirmed elsewhere', 100));
    await closePage(first);

    const second = await openPage();
    expect(second.drafts.getPendingChannelSend(CHANNEL, ID_A)).toBeDefined();
    // Another tab confirms the send after this page read it.
    await second.api.deleteStoredSend(ID_A.toLowerCase());
    expect(await second.api.readStoredSends()).toEqual([]);
  });

  it('does not bring sends back when the session was reset while they were being read', async () => {
    const first = await openPage();
    first.drafts.addPendingChannelSend(CHANNEL, pending(ID_A, 'old session', 100));
    await closePage(first);

    const { drafts, api } = await loadPage();
    const restoring = drafts.restorePendingSends(USER);
    api.sessionStore.setState({ accessToken: 'token' });
    api.sessionStore.setState({ accessToken: undefined });
    await restoring;

    expect(drafts.getPendingChannelSend(CHANNEL, ID_A)).toBeUndefined();
  });

  it('puts restored sends first, oldest first, keeps a newer copy, and saves earlier sends', async () => {
    const first = await openPage();
    first.drafts.addPendingChannelSend(CHANNEL, pending(ID_B, 'second', 200));
    first.drafts.addPendingChannelSend(CHANNEL, pending(ID_A, 'first', 100));
    first.drafts.addPendingChannelSend(CHANNEL, pending(ID_C, 'old copy', 300));
    await closePage(first);

    const { drafts, api } = await loadPage();
    // A send starts before the signed-in user is known: it is saved once the restore runs.
    drafts.addPendingChannelSend(CHANNEL, pending(ID_C, 'new copy', 400));
    await drafts.restorePendingSends(USER);

    const { renderHook } = await import('@testing-library/react');
    const { result } = renderHook(() => drafts.usePendingChannelSends(CHANNEL));
    expect(result.current.map((row) => row.body)).toEqual(['first', 'second', 'new copy']);
    expect(bodies(await api.readStoredSends())).toEqual(['first', 'new copy', 'second']);
  });

  it('confirms a restored send whose canonical copy is already in the loaded feed', async () => {
    const first = await openPage();
    first.drafts.addPendingChannelSend(CHANNEL, pending(ID_A, 'stored after all', 100));
    await closePage(first);

    const { drafts, api } = await loadPage();
    const canonical = {
      id: '0190f5a2-7c1e-7b3a-9f4d-0000000000aa',
      seq: '1',
      channelId: CHANNEL,
      authorId: USER,
      clientMsgId: ID_A.toLowerCase(),
      body: 'stored after all',
      createdAt: new Date(0).toISOString(),
      version: 1,
      editedAt: null,
    } as unknown as MessageResponse;
    const { renderHook, waitFor } = await import('@testing-library/react');
    renderHook(() => {
      drafts.useOutbox(CHANNEL, USER, [canonical]);
    });

    await waitFor(async () => {
      expect(await api.readStoredSends()).toEqual([]);
    });
    expect(drafts.getPendingChannelSend(CHANNEL, ID_A)).toBeUndefined();
  });

  it('drops records it does not recognize', async () => {
    const first = await openPage();
    first.drafts.addPendingChannelSend(CHANNEL, pending(ID_A, 'good', 100));
    await first.api.saveStoredSend({
      clientMsgId: 'x',
      channelId: CHANNEL,
      userId: USER,
      row: { body: 1 },
    });
    await closePage(first);

    const second = await openPage();
    expect(bodies(await second.api.readStoredSends())).toEqual(['good']);
    expect(second.drafts.getPendingChannelSend(CHANNEL, 'x')).toBeUndefined();
  });

  it('keeps sending working without IndexedDB', async () => {
    vi.stubGlobal('indexedDB', undefined);
    const page = await openPage();
    page.drafts.addPendingChannelSend(CHANNEL, pending(ID_A, 'memory only', 100));
    expect(page.drafts.getPendingChannelSend(CHANNEL, ID_A)?.body).toBe('memory only');
    expect(await page.api.readStoredSends()).toEqual([]);
  });
});
