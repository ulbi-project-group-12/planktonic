import { z } from 'zod';

/**
 * The id of the question the panel shows, per workspace and per tab, so that closing and
 * reopening the panel returns to it. Only the id is stored: the api answers `404` to anyone but
 * its author. The map is the fallback for a browser that refuses storage.
 */
const fallback = new Map<string, string>();
const listeners = new Set<() => void>();

const KEY_PREFIX = 'ai-panel:';
const storageKey = (workspaceSlug: string) => `${KEY_PREFIX}${workspaceSlug}`;

export function readStoredRequestId(workspaceSlug: string): string | null {
  const key = storageKey(workspaceSlug);
  let value: string | null | undefined;
  try {
    value = window.sessionStorage.getItem(key);
  } catch {
    value = null;
  }
  value ??= fallback.get(key);
  return z.uuid().safeParse(value).data ?? null;
}

export function storeRequestId(workspaceSlug: string, requestId: string): void {
  const key = storageKey(workspaceSlug);
  try {
    window.sessionStorage.setItem(key, requestId);
    fallback.delete(key);
  } catch {
    fallback.set(key, requestId);
  }
  listeners.forEach((listener) => {
    listener();
  });
}

export function clearStoredRequestId(workspaceSlug: string): void {
  const key = storageKey(workspaceSlug);
  fallback.delete(key);
  try {
    window.sessionStorage.removeItem(key);
  } catch {
    // Nothing was stored there.
  }
  listeners.forEach((listener) => {
    listener();
  });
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
  listeners.forEach((listener) => {
    listener();
  });
}

export function subscribeStoredRequestId(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
