import { PRODUCT_SLUG } from '@app/config/product';
import { keyOf, type OutgoingMessage } from './outgoing-messages';

/**
 * IndexedDB copy of the sends the server has not confirmed yet (UL-194), so a failed or in-flight
 * message survives a reload or a closed tab. One record per send under its `clientMsgId`.
 *
 * IndexedDB rather than `localStorage`: it is not limited to a few megabytes shared with the rest of
 * the origin, it stores structured records without a JSON round-trip of the whole set on every
 * change, and one record can be written or deleted on its own. The API used here (open, getAll, put,
 * delete, clear) is small enough that a wrapper library would add more than it saves.
 *
 * Every operation is best effort: private mode, a full disk or a blocked database only mean the
 * copy is missing, never that sending fails.
 */

const DB_NAME = `${PRODUCT_SLUG}_outbox`;
const DB_VERSION = 1;
const STORE = 'sends';

/** One stored send. `clientMsgId` is the lower-cased match key (see `keyOf`). */
export interface StoredSend {
  readonly clientMsgId: string;
  readonly channelId: string;
  readonly row: OutgoingMessage;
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
      // A newer version opened in another tab: step aside, the next operation reopens.
      db.onversionchange = () => {
        db.close();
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
          tx.oncomplete = () => { resolve(); };
          tx.onerror = () => { resolve(); };
          tx.onabort = () => { resolve(); };
          operation(tx.objectStore(STORE));
        } catch {
          resolve();
        }
      }),
  );
}

/** Saves (or replaces) the stored copy of one send. */
export function saveStoredSend(channelId: string, row: OutgoingMessage): Promise<void> {
  const record: StoredSend = { clientMsgId: keyOf(row.clientMsgId), channelId, row };
  return write((store) => store.put(record));
}

/** Drops the stored copy of one send: it was confirmed or the user removed it. */
export function deleteStoredSend(clientMsgId: string): Promise<void> {
  return write((store) => store.delete(keyOf(clientMsgId)));
}

/** Empties the store: the session ended, so nothing of it may be left on this device. */
export function clearStoredSends(): Promise<void> {
  return write((store) => store.clear());
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** Shape check for a record written by this or an older build; anything else is skipped. */
function isStoredSend(value: unknown): value is StoredSend {
  if (!isRecord(value) || typeof value.clientMsgId !== 'string') return false;
  if (typeof value.channelId !== 'string' || !isRecord(value.row)) return false;
  const { row } = value;
  if (typeof row.clientMsgId !== 'string' || typeof row.body !== 'string') return false;
  if (typeof row.createdAt !== 'number') return false;
  if (row.status === 'pending') return true;
  return (
    row.status === 'failed' &&
    isRecord(row.failure) &&
    typeof row.failure.retryable === 'boolean' &&
    typeof row.failure.reason === 'string'
  );
}

/** Every stored send, oldest first. Resolves to an empty list when storage is unavailable. */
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
            const records = (request.result as unknown[]).filter(isStoredSend);
            resolve(records.sort((a, b) => a.row.createdAt - b.row.createdAt));
          };
          request.onerror = () => { resolve([]); };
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
