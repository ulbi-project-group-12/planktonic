import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OutgoingMessage } from './outgoing-messages';

const CHANNEL = '0190f5a2-7c1e-7b3a-9f4d-2a6b8c1d0e5f';
const OTHER_CHANNEL = '0190f5a2-7c1e-7b3a-9f4d-2a6b8c1d0e60';
const ID_A = '0190F5A2-7C1E-7B3A-9F4D-00000000000A';
const ID_B = '0190f5a2-7c1e-7b3a-9f4d-00000000000b';
const ID_C = '0190f5a2-7c1e-7b3a-9f4d-00000000000c';

type Drafts = typeof import('./composer-drafts');
type Storage = typeof import('./outbox-storage');
type Api = typeof import('@/shared/api');

interface Page {
  drafts: Drafts;
  storage: Storage;
  api: Api;
}

let pages: Page[] = [];

/**
 * Opens a "page": fresh module instances over the same IndexedDB, as after a reload. Waits for the
 * page's own restore to finish.
 */
async function openPage(): Promise<Page> {
  vi.resetModules();
  const drafts = await import('./composer-drafts');
  const storage = await import('./outbox-storage');
  const api = await import('@/shared/api');
  await drafts.restorePendingSends();
  const page = { drafts, storage, api };
  pages.push(page);
  return page;
}

/** Closes a page: its pending writes land first, then its connection closes. */
async function closePage(page: Page): Promise<void> {
  await page.storage.readStoredSends();
  await page.storage.closeOutboxStorage();
}

function pending(clientMsgId: string, body: string, createdAt: number): OutgoingMessage {
  return { clientMsgId, body, createdAt, status: 'pending' };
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
  for (const page of pages) await page.storage.closeOutboxStorage();
  vi.unstubAllGlobals();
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

    const stored = await first.storage.readStoredSends();
    expect(stored.map((s) => s.row.body)).toEqual(['kept']);
    await closePage(first);

    const second = await openPage();
    expect(second.drafts.getPendingChannelSend(CHANNEL, ID_A)).toBeUndefined();
    expect(second.drafts.getPendingChannelSend(CHANNEL, ID_B)).toBeUndefined();
    expect(second.drafts.getPendingChannelSend(CHANNEL, ID_C)?.body).toBe('kept');
  });

  it('empties storage when the session ends, including sends this page never loaded', async () => {
    const first = await openPage();
    first.drafts.addPendingChannelSend(CHANNEL, pending(ID_A, 'earlier tab', 100));
    await closePage(first);

    // A page that has not restored anything yet (another tab, or a restore still running).
    vi.resetModules();
    const api = await import('@/shared/api');
    const storage = await import('./outbox-storage');
    await import('./composer-drafts');
    pages.push({ api, storage, drafts: await import('./composer-drafts') });
    api.sessionStore.setState({ accessToken: 'token' });
    api.sessionStore.setState({ accessToken: undefined });

    expect(await storage.readStoredSends()).toEqual([]);
  });

  it('does not bring sends back when the session was reset while they were being read', async () => {
    const first = await openPage();
    first.drafts.addPendingChannelSend(CHANNEL, pending(ID_A, 'old session', 100));
    await closePage(first);

    vi.resetModules();
    const drafts = await import('./composer-drafts');
    const storage = await import('./outbox-storage');
    const api = await import('@/shared/api');
    pages.push({ drafts, storage, api });
    const restoring = drafts.restorePendingSends();
    api.sessionStore.setState({ accessToken: 'token' });
    api.sessionStore.setState({ accessToken: undefined });
    await restoring;

    expect(drafts.getPendingChannelSend(CHANNEL, ID_A)).toBeUndefined();
    expect(await storage.readStoredSends()).toEqual([]);
  });

  it('puts restored sends ahead of new ones, oldest first, and keeps a newer copy of a key', async () => {
    const first = await openPage();
    first.drafts.addPendingChannelSend(CHANNEL, pending(ID_B, 'second', 200));
    first.drafts.addPendingChannelSend(CHANNEL, pending(ID_A, 'first', 100));
    first.drafts.addPendingChannelSend(CHANNEL, pending(ID_C, 'old copy', 300));
    await closePage(first);

    vi.resetModules();
    const drafts = await import('./composer-drafts');
    const storage = await import('./outbox-storage');
    const api = await import('@/shared/api');
    pages.push({ drafts, storage, api });
    // The page's own module-load restore is still reading; a send starts meanwhile.
    drafts.addPendingChannelSend(CHANNEL, pending(ID_C, 'new copy', 400));
    await drafts.restorePendingSends();

    const rows = drafts.getPendingChannelSend(CHANNEL, ID_C);
    expect(rows).toMatchObject({ body: 'new copy', status: 'pending' });
    const { renderHook } = await import('@testing-library/react');
    const { result } = renderHook(() => drafts.usePendingChannelSends(CHANNEL));
    expect(result.current.map((row) => row.body)).toEqual(['first', 'second', 'new copy']);
  });

  it('skips records it does not recognize', async () => {
    const first = await openPage();
    first.drafts.addPendingChannelSend(CHANNEL, pending(ID_A, 'good', 100));
    await closePage(first);
    // A record from a broken or future build.
    await new Promise<void>((resolve, reject) => {
      const open = indexedDB.open('planktonic_outbox');
      open.onsuccess = () => {
        const tx = open.result.transaction('sends', 'readwrite');
        tx.objectStore('sends').put({ clientMsgId: 'x', channelId: CHANNEL, row: { body: 1 } });
        tx.oncomplete = () => {
          open.result.close();
          resolve();
        };
        tx.onerror = () => { reject(new Error('seed failed')); };
      };
    });

    const second = await openPage();
    expect((await second.storage.readStoredSends()).map((s) => s.row.body)).toEqual(['good']);
    expect(second.drafts.getPendingChannelSend(CHANNEL, 'x')).toBeUndefined();
  });

  it('keeps sending working without IndexedDB', async () => {
    vi.stubGlobal('indexedDB', undefined);
    const page = await openPage();
    page.drafts.addPendingChannelSend(CHANNEL, pending(ID_A, 'memory only', 100));
    expect(page.drafts.getPendingChannelSend(CHANNEL, ID_A)?.body).toBe('memory only');
    expect(await page.storage.readStoredSends()).toEqual([]);
  });
});
