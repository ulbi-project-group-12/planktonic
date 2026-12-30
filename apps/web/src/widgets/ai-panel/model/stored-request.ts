import { z } from 'zod';

/**
 * The ids of the panel's questions, per workspace and per tab: the one it shows, so that closing
 * and reopening the panel returns to it, and the earlier ones the person left before their state
 * was known. Only ids are stored: the api answers `404` to anyone but their author. The map holds
 * what the browser refused to store (no storage, or no room), until a write succeeds.
 */
const fallback = new Map<string, string | null>();
const listeners = new Set<() => void>();

const KEY_PREFIX = 'ai-panel:';
const currentKey = (workspaceSlug: string) => `${KEY_PREFIX}${workspaceSlug}`;
// A slug has no colon, so no workspace's own key looks like this.
const earlierKey = (workspaceSlug: string) => `${KEY_PREFIX}earlier:${workspaceSlug}`;
const catchUpsKey = (workspaceSlug: string) => `${KEY_PREFIX}catch-ups:${workspaceSlug}`;
/** The session (`sid`) the ids belong to. */
const OWNER_KEY = `${KEY_PREFIX}:session`;

function read(key: string): string | null {
  // Newer than what is stored.
  const refused = fallback.get(key);
  if (refused !== undefined) return refused;
  try {
    return window.sessionStorage.getItem(key);
  } catch {
    return null;
  }
}

function write(key: string, value: string | null): void {
  try {
    if (value === null) window.sessionStorage.removeItem(key);
    else window.sessionStorage.setItem(key, value);
    fallback.delete(key);
  } catch {
    fallback.set(key, value);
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

/** Brings one of the panel's questions on screen; the one there now goes to the end of the line. */
export function showStoredRequest(workspaceSlug: string, requestId: string): void {
  if (readStoredRequestId(workspaceSlug) === requestId) return;
  setStoredRequestAside(workspaceSlug);
  forgetEarlier(workspaceSlug, requestId);
  storeRequestId(workspaceSlug, requestId);
}

/** Forgets one of the panel's questions, on screen or not. */
export function dropStoredRequest(workspaceSlug: string, requestId: string): void {
  forgetEarlier(workspaceSlug, requestId);
  if (readStoredRequestId(workspaceSlug) === requestId) clearStoredRequestId(workspaceSlug);
}

function forgetEarlier(workspaceSlug: string, requestId: string): void {
  writeEarlier(
    workspaceSlug,
    readEarlier(workspaceSlug).filter((id) => id !== requestId),
  );
}

/** The catch-ups among the panel's questions, as `position=id`; one it has let go of is none. */
function readCatchUps(workspaceSlug: string): [position: string, requestId: string][] {
  const kept = [readStoredRequestId(workspaceSlug), ...readEarlier(workspaceSlug)];
  return (read(catchUpsKey(workspaceSlug)) ?? '').split(',').flatMap((entry) => {
    const [position = '', requestId = ''] = entry.split('=');
    return kept.includes(requestId) ? [[position, requestId]] : [];
  });
}

/** The request that has summarized this position already, so that a second press opens it. */
export function findStoredCatchUp(workspaceSlug: string, position: string): string | null {
  return readCatchUps(workspaceSlug).find(([known]) => known === position)?.[1] ?? null;
}

/** For a request the panel holds already (`storeRequestId`). */
export function rememberCatchUp(workspaceSlug: string, position: string, requestId: string): void {
  const others = readCatchUps(workspaceSlug).filter(([known]) => known !== position);
  const entries = [...others, [position, requestId]].map((entry) => entry.join('='));
  write(catchUpsKey(workspaceSlug), entries.join(','));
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

/** Names the session the ids belong to; drops those of another one unless they are known as ours. */
export function claimStoredRequestIds(sessionId: string, areOurs: boolean): void {
  if (read(OWNER_KEY) === sessionId) return;
  if (!areOurs) clearAllStoredRequestIds();
  write(OWNER_KEY, sessionId);
}

export function subscribeStoredRequestId(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
