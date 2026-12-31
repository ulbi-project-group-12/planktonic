import { PRODUCT_SLUG } from '@app/config/product';

/**
 * IndexedDB copy of the sends the server has not confirmed yet (UL-194), so a failed or in-flight
 * message survives a reload or a closed tab. One record per send under its `clientMsgId`.
 *
 * IndexedDB rather than `localStorage`: it is not limited to a few megabytes shared with the rest of
 * the origin, it stores structured records without a JSON round-trip of the whole set on every
 * change, and one record can be written or deleted on its own. The API used here (open, getAll, put,
 * delete, clear) is small enough that a wrapper library would add more than it saves.
 *
 * It lives in `shared/api` because sign-out (`signOut`) drops the account's sends from whatever page
 * it runs on.
 *
 * Every operation is best effort: private mode, a full disk or a blocked database only mean the
 * copy is missing, never that sending fails.
 */

const DB_NAME = `${PRODUCT_SLUG}_outbox`;
const DB_VERSION = 1;
const STORE = 'sends';
const TAB_LOCK_PREFIX = `${PRODUCT_SLUG}_outbox_tab_`;

/**
 * One stored send. `clientMsgId` is the match key (the caller lower-cases it), `userId` the account
 * that sent it, `tabId` the page that last wrote it, `row` the caller's own (unchecked) data.
 */
export interface StoredSend {
  readonly clientMsgId: string;
  readonly channelId: string;
  /** For a reply, whose `channelId` is the key of its thread: the channel. Missing in old records. */
  readonly threadIn?: string;
  readonly userId: string;
  readonly tabId: string;
  /**
   * Equal to `tabId`: that page still runs, but no longer shows the send, and any page of the account
   * may take it. The id itself stays, because a page loaded before UL-837 deletes another account's
   * record that no open page holds. That page also keeps this field when it takes a copy over: with
   * its own `tabId` beside it, it says nothing.
   */
  readonly releasedBy?: string;
  readonly row: unknown;
}

/**
 * Whether the copy is still in the hands `known` was read in, or free from them. Not when its page
 * had let go of it and has taken it back since.
 */
function isUntaken(current: StoredSend, known: Pick<StoredSend, 'tabId' | 'releasedBy'>): boolean {
  if (current.tabId !== known.tabId) return false;
  return current.releasedBy === current.tabId || known.releasedBy !== known.tabId;
}

/** Identifies this page among the open tabs of the browser. */
export const OUTBOX_TAB_ID: string =
  typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : `${String(Date.now())}-${String(Math.random())}`;

let tabLockHeld = false;

/**
 * Holds a Web Lock named after this page for as long as the page lives. Another page then knows
 * that the sends this page wrote are still in its hands (an in-flight send is not "interrupted").
 */
function holdTabLock(): void {
  if (tabLockHeld || typeof navigator === 'undefined' || !('locks' in navigator)) return;
  tabLockHeld = true;
  void navigator.locks
    .request(`${TAB_LOCK_PREFIX}${OUTBOX_TAB_ID}`, () => new Promise<never>(() => undefined))
    .catch(() => undefined);
}

/**
 * Ids of the other pages of this browser that are still open (they hold their tab lock), or
 * `undefined` when the browser cannot tell: then any page may be (UL-808).
 */
export async function liveOutboxTabs(): Promise<ReadonlySet<string> | undefined> {
  if (typeof navigator === 'undefined' || !('locks' in navigator)) return undefined;
  try {
    const { held } = await navigator.locks.query();
    return (
      held &&
      new Set(
        held
          .map((lock) => lock.name ?? '')
          .filter((name) => name.startsWith(TAB_LOCK_PREFIX))
          .map((name) => name.slice(TAB_LOCK_PREFIX.length)),
      )
    );
  } catch {
    return undefined;
  }
}

let opening: Promise<IDBDatabase | undefined> | undefined;

function openDatabase(): Promise<IDBDatabase | undefined> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(undefined);
  opening ??= new Promise<IDBDatabase | undefined>((resolve) => {
    let request: IDBOpenDBRequest;
    try {
      request = indexedDB.open(DB_NAME, DB_VERSION);
    } catch {
      resolve(undefined);
      return;
    }
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE)) {
        db.createObjectStore(STORE, { keyPath: 'clientMsgId' });
      }
    };
    request.onsuccess = () => {
      const db = request.result;
      // A newer version opened in another tab, or the browser closed the connection (storage
      // eviction): step aside, the next operation reopens.
      db.onversionchange = () => {
        db.close();
        opening = undefined;
      };
      db.onclose = () => {
        opening = undefined;
      };
      resolve(db);
    };
    request.onerror = () => {
      opening = undefined;
      resolve(undefined);
    };
    request.onblocked = () => {
      opening = undefined;
      resolve(undefined);
    };
  });
  return opening;
}

/**
 * Runs one read-write operation. Operations are queued on the same open promise, so their
 * transactions are created, and therefore applied, in call order. Resolves to whether it was applied.
 */
function write(operation: (store: IDBObjectStore) => void): Promise<boolean> {
  return openDatabase().then(
    (db) =>
      new Promise<boolean>((resolve) => {
        if (!db) {
          resolve(false);
          return;
        }
        try {
          const tx = db.transaction(STORE, 'readwrite');
          tx.oncomplete = () => {
            resolve(true);
          };
          tx.onerror = () => {
            resolve(false);
          };
          tx.onabort = () => {
            resolve(false);
          };
          operation(tx.objectStore(STORE));
        } catch {
          resolve(false);
        }
      }),
  );
}

/**
 * Saves (or replaces) the stored copy of one send, unless another page holds it. A copy that is
 * missing, whoever removed it, is added while the send `isWanted`, asked at that very moment.
 */
export function saveStoredSend(
  send: Omit<StoredSend, 'tabId'>,
  isWanted: () => boolean = () => true,
): Promise<boolean> {
  holdTabLock();
  return write((store) => {
    const request = store.get(send.clientMsgId);
    request.onsuccess = () => {
      const current: unknown = request.result;
      if (isStoredSend(current) ? current.tabId !== OUTBOX_TAB_ID : !isWanted()) return;
      store.put({ ...send, tabId: OUTBOX_TAB_ID } satisfies StoredSend);
    };
  });
}

/** Changes a stored copy, but only as long as `isUntaken`: not a deleted or a taken one. */
function changeIfHeldBy(
  known: Pick<StoredSend, 'clientMsgId' | 'tabId' | 'releasedBy'>,
  change: (store: IDBObjectStore, current: StoredSend) => void,
): Promise<boolean> {
  return write((store) => {
    const request = store.get(known.clientMsgId);
    request.onsuccess = () => {
      const current: unknown = request.result;
      if (isStoredSend(current) && isUntaken(current, known)) change(store, current);
    };
  });
}

/**
 * Makes this page the holder of a send a closed page left, so that other pages see it is in the
 * hands of an open one (UL-808). Of several pages that found the same send one gets it, as it is
 * stored now: its page may have changed it after `send` was read. `false` says that another has it.
 * `undefined`: nobody is known to, the copy is gone or storage took no change.
 */
export async function claimStoredSend(send: StoredSend): Promise<StoredSend | false | undefined> {
  holdTabLock();
  let claimed: StoredSend | false | undefined;
  const applied = await write((store) => {
    const request = store.get(send.clientMsgId);
    request.onsuccess = () => {
      const current: unknown = request.result;
      if (!isStoredSend(current)) return;
      claimed = isUntaken(current, send) && {
        ...current,
        tabId: OUTBOX_TAB_ID,
        releasedBy: undefined,
      };
      if (claimed) store.put(claimed);
    };
  });
  return applied ? claimed : undefined;
}

/**
 * Lets go of a copy this page holds: it will not show the send, so the next page of its account that
 * opens may (UL-808, UL-837).
 */
export function releaseStoredSend(clientMsgId: string): Promise<boolean> {
  return changeIfHeldBy({ clientMsgId, tabId: OUTBOX_TAB_ID }, (store, current) => {
    store.put({ ...current, releasedBy: OUTBOX_TAB_ID });
  });
}

/** Drops a send that no open page holds and nobody will restore. */
export function deleteAbandonedSend(send: StoredSend): Promise<boolean> {
  return changeIfHeldBy(send, (store) => {
    store.delete(send.clientMsgId);
  });
}

/** Drops a send the user removed here; a copy another page holds is that page's to drop. */
export function deleteHeldSend(clientMsgId: string): Promise<boolean> {
  return changeIfHeldBy({ clientMsgId, tabId: OUTBOX_TAB_ID }, (store) => {
    store.delete(clientMsgId);
  });
}

/** Drops the stored copy of a send the server has, whichever page holds it. */
export function deleteStoredSend(clientMsgId: string): Promise<boolean> {
  return write((store) => store.delete(clientMsgId));
}

/**
 * The user signed out: none of their sends may be left on this device. Those of other accounts wait
 * for their owners (UL-837). Without `userId` nobody can tell them apart, and all of them go. So
 * does a record that names no account.
 */
export function clearStoredSends(userId?: string): Promise<boolean> {
  return write((store) => {
    if (userId === undefined) {
      store.clear();
      return;
    }
    const request = store.openCursor();
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) return;
      const { userId: owner } = cursor.value as Partial<Record<keyof StoredSend, unknown>>;
      if (typeof owner !== 'string' || owner === userId) cursor.delete();
      cursor.continue();
    };
  });
}

function isStoredSend(value: unknown): value is StoredSend {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.clientMsgId === 'string' &&
    typeof record.channelId === 'string' &&
    typeof record.userId === 'string' &&
    typeof record.tabId === 'string'
  );
}

/**
 * Every stored send whose envelope is intact; `row` is left for the caller to check. Resolves to
 * an empty list when storage is unavailable.
 */
export function readStoredSends(): Promise<StoredSend[]> {
  return openDatabase().then(
    (db) =>
      new Promise<StoredSend[]>((resolve) => {
        if (!db) {
          resolve([]);
          return;
        }
        try {
          const request = db.transaction(STORE, 'readonly').objectStore(STORE).getAll();
          request.onsuccess = () => {
            resolve((request.result as unknown[]).filter(isStoredSend));
          };
          request.onerror = () => {
            resolve([]);
          };
        } catch {
          resolve([]);
        }
      }),
  );
}

/** Test-only: closes the connection so the next operation opens the current `indexedDB`. */
export async function closeOutboxStorage(): Promise<void> {
  const db = await opening;
  db?.close();
  opening = undefined;
}
