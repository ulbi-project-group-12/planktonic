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
 * It lives in `shared/api` because sign-out (`signOut`) empties it from whatever page it runs on.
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
  readonly userId: string;
  readonly tabId: string;
  readonly row: unknown;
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

/** Ids of the other pages of this browser that are still open (they hold their tab lock). */
export async function liveOutboxTabs(): Promise<ReadonlySet<string>> {
  if (typeof navigator === 'undefined' || !('locks' in navigator)) return new Set();
  try {
    const { held = [] } = await navigator.locks.query();
    return new Set(
      held
        .map((lock) => lock.name ?? '')
        .filter((name) => name.startsWith(TAB_LOCK_PREFIX))
        .map((name) => name.slice(TAB_LOCK_PREFIX.length)),
    );
  } catch {
    return new Set();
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
 * transactions are created, and therefore applied, in call order.
 */
function write(operation: (store: IDBObjectStore) => void): Promise<void> {
  return openDatabase().then(
    (db) =>
      new Promise<void>((resolve) => {
        if (!db) {
          resolve();
          return;
        }
        try {
          const tx = db.transaction(STORE, 'readwrite');
          tx.oncomplete = () => {
            resolve();
          };
          tx.onerror = () => {
            resolve();
          };
          tx.onabort = () => {
            resolve();
          };
          operation(tx.objectStore(STORE));
        } catch {
          resolve();
        }
      }),
  );
}

/** Saves (or replaces) the stored copy of one send, as written by this page. */
export function saveStoredSend(send: Omit<StoredSend, 'tabId'>): Promise<void> {
  holdTabLock();
  const record: StoredSend = { ...send, tabId: OUTBOX_TAB_ID };
  return write((store) => store.put(record));
}

/** Drops the stored copy of one send: it was confirmed or the user removed it. */
export function deleteStoredSend(clientMsgId: string): Promise<void> {
  return write((store) => store.delete(clientMsgId));
}

/** Empties the store: the session ended, so nothing of it may be left on this device. */
export function clearStoredSends(): Promise<void> {
  return write((store) => store.clear());
}

/**
 * Drops the stored sends of `userId`, whose session another account has replaced. Only theirs: by
 * now a third account may have signed in and saved sends of its own.
 */
export function deleteStoredSendsOf(userId: string): Promise<void> {
  return write((store) => {
    const request = store.openCursor();
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) return;
      const record: unknown = cursor.value;
      if (isStoredSend(record) && record.userId === userId) cursor.delete();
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
