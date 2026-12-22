import { z } from 'zod';

/**
 * The ids of the panel's questions, per workspace and per tab: the one it shows, so that closing
 * and reopening the panel returns to it, and the earlier ones the person left before their state
 * was known. Only ids are stored: the api answers `404` to anyone but their author. The map is
 * the fallback for a browser that refuses storage.
 */
const fallback = new Map<string, string>();
const listeners = new Set<() => void>();

const KEY_PREFIX = 'ai-panel:';
const currentKey = (workspaceSlug: string) => `${KEY_PREFIX}${workspaceSlug}`;
// A slug has no colon, so no workspace's own key looks like this.
const earlierKey = (workspaceSlug: string) => `${KEY_PREFIX}earlier:${workspaceSlug}`;

function read(key: string): string | null {
  let value: string | null;
  try {
    value = window.sessionStorage.getItem(key);
  } catch {
    value = null;
  }
  return value ?? fallback.get(key) ?? null;
}

function write(key: string, value: string | null): void {
  fallback.delete(key);
  try {
    if (value === null) window.sessionStorage.removeItem(key);
    else window.sessionStorage.setItem(key, value);
  } catch {
    if (value !== null) fallback.set(key, value);
  }
}

function notify(): void {
  listeners.forEach((listener) => {
    listener();
  });
}

export function readStoredRequestId(workspaceSlug: string): string | null {
  return z.uuid().safeParse(read(currentKey(workspaceSlug))).data ?? null;
}

function readEarlier(workspaceSlug: string): string[] {
  const ids = (read(earlierKey(workspaceSlug)) ?? '').split(',');
  return ids.filter((id) => z.uuid().safeParse(id).success);
}

function writeEarlier(workspaceSlug: string, ids: string[]): void {
  write(earlierKey(workspaceSlug), ids.length > 0 ? ids.join(',') : null);
}

export function countEarlierRequests(workspaceSlug: string): number {
  return readEarlier(workspaceSlug).length;
}

export function storeRequestId(workspaceSlug: string, requestId: string): void {
  write(currentKey(workspaceSlug), requestId);
  notify();
}

export function clearStoredRequestId(workspaceSlug: string): void {
  write(currentKey(workspaceSlug), null);
  notify();
}

/** Makes room for a new question without losing the one on screen: it goes to the end of the line. */
export function setStoredRequestAside(workspaceSlug: string): void {
  const current = readStoredRequestId(workspaceSlug);
  if (current === null) return;
  writeEarlier(workspaceSlug, [
    ...readEarlier(workspaceSlug).filter((id) => id !== current),
    current,
  ]);
  clearStoredRequestId(workspaceSlug);
}

/** Shows the question that has waited longest, so going round reaches each of several. */
export function returnToEarlierRequest(workspaceSlug: string): void {
  const [first, ...rest] = readEarlier(workspaceSlug);
  if (first === undefined) return;
  writeEarlier(workspaceSlug, rest);
  storeRequestId(workspaceSlug, first);
}

/** For the end of a session: the questions of every workspace belong to the account that left. */
export function clearAllStoredRequestIds(): void {
  fallback.clear();
  try {
    for (const key of Object.keys(window.sessionStorage)) {
      if (key.startsWith(KEY_PREFIX)) window.sessionStorage.removeItem(key);
    }
  } catch {
    // Nothing was stored there.
  }
  notify();
}

export function subscribeStoredRequestId(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
