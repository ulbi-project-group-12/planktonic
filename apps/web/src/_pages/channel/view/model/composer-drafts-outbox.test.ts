import { IDBFactory } from 'fake-indexeddb';
import { PRODUCT_SLUG } from '@app/config/product';
import type { MessageResponse } from '@app/contracts';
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

/** Makes `navigator.locks.query()` report these tab locks as held by open pages. */
function stubLiveTabs(tabIds: readonly string[]): void {
  Object.defineProperty(navigator, 'locks', {
    configurable: true,
    value: {
      request: () => new Promise(() => undefined),
      query: () =>
        Promise.resolve({
          held: tabIds.map((id) => ({
            name: `${PRODUCT_SLUG}_outbox_tab_${id}`,
            mode: 'exclusive',
          })),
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

  it('empties storage on sign-out from a page that never opened a channel', async () => {
    const first = await openPage();
    first.drafts.addPendingChannelSend(CHANNEL, pending(ID_A, 'before sign-out', 100));
    await closePage(first);

    vi.resetModules();
    const api = await import('@/shared/api');
    pages.push({ api, drafts: first.drafts });
    api.sessionStore.setState({ accessToken: 'token' });
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json({}));
    await api.signOut();

    expect(await api.readStoredSends()).toEqual([]);
  });

  it('never gives one account the sends of another, and deletes them', async () => {
    const first = await openPage(OTHER_USER);
    first.drafts.addPendingChannelSend(CHANNEL, pending(ID_A, 'not yours', 100));
    await closePage(first);

    const second = await openPage(USER);
    expect(second.drafts.getPendingChannelSend(CHANNEL, ID_A)).toBeUndefined();
    expect(await second.api.readStoredSends()).toEqual([]);
  });

  it('leaves every stored send alone when another account takes the session over (UL-804)', async () => {
    const tokenOf = (sub: string) => `header.${btoa(JSON.stringify({ sub }))}.signature`;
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
    vi.stubGlobal('location', { replace: leave });
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      Response.json({ accessToken: tokenOf(OTHER_USER) }),
    );
    await api.refreshAccessToken();
    // The answer of a send that was in flight finds nothing to change either.
    drafts.failPendingChannelSend(CHANNEL, ID_A, { retryable: false, reason: 'rejected' });
    drafts.confirmPendingChannelSend(CHANNEL, ID_A);

    expect(leave).toHaveBeenCalledTimes(1);
    expect(drafts.getPendingChannelSend(CHANNEL, ID_A)).toBeUndefined();
    expect(await api.readStoredSends()).toEqual(before);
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

    it('deletes them once no open tab holds them', async () => {
      const theirs = await openPage(OTHER_USER);
      theirs.drafts.addPendingChannelSend(CHANNEL, pending(ID_A, 'theirs', 100));
      await theirs.api.readStoredSends();
      stubLiveTabs([theirs.api.OUTBOX_TAB_ID]);
      const mine = await openPage(USER);
      await closePage(theirs);
      stubLiveTabs([mine.api.OUTBOX_TAB_ID]);

      const next = await openPage(USER);
      expect(await next.api.readStoredSends()).toEqual([]);
    });

    it('deletes what the previous user of this same page left', async () => {
      const { drafts, api } = await openPage(OTHER_USER);
      drafts.addPendingChannelSend(CHANNEL, pending(ID_A, 'theirs', 100));
      stubLiveTabs([api.OUTBOX_TAB_ID]);
      api.sessionStore.setState({ accessToken: 'token' });
      api.sessionStore.setState({ accessToken: undefined });

      await drafts.restorePendingSends(USER);
      expect(drafts.getPendingChannelSend(CHANNEL, ID_A)).toBeUndefined();
      expect(await api.readStoredSends()).toEqual([]);
    });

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
