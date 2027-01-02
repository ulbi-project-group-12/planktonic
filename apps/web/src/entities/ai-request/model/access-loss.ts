import type { Query, QueryClient } from '@tanstack/react-query';
import { isAiTerminalStatus } from '@app/contracts';
import { type AiRequest, getAiRequestGetQueryKey, hasApiStatus } from '@/shared/api';

const AI_REQUEST_KEY = /^\/api\/ai\/requests\/[^/]+$/;

export function isAiRequest({ queryKey: [first] }: Query): boolean {
  return typeof first === 'string' && AI_REQUEST_KEY.test(first);
}

/** Whether the question is known to be still under way, so that nothing of an answer is cached. */
function isUnderWay({ state }: Query): boolean {
  const request = state.data as AiRequest | undefined;
  return request !== undefined && !isAiTerminalStatus(request.status);
}

/** A request whose answer is cached: text written from messages the person may no longer see. */
export function isAiAnswer(query: Query): boolean {
  return isAiRequest(query) && Boolean((query.state.data as AiRequest | undefined)?.result);
}

/** The api asks to wait: the next poll of the page reads, once the wait is over. */
function mustWait({ state }: Query): boolean {
  return state.fetchStatus === 'idle' && hasApiStatus(state.error, 429);
}

/**
 * A request that has ended, or is being read now and may end with that read. After missed events
 * these are read again; one under way is followed by the page that shows it.
 */
export function isAiAnswerRead(query: Query): boolean {
  if (!isAiRequest(query) || (query.getObserversCount() > 0 && mustWait(query))) return false;
  return query.state.fetchStatus !== 'idle' || !isUnderWay(query);
}

/**
 * The user lost access to something: no answer known so far may stay on screen, whatever it cites.
 * The api also hides an answer written from a source it does not cite, and the client cannot tell
 * which. The finished ones lose their data at once and not in a `result: null`, which would claim
 * that the answer is hidden before the api has said so. A read under way may have checked the old
 * access, so it never lands. What is on screen is read again, the rest goes.
 */
export function dropAiAnswers(queryClient: QueryClient): Promise<void> {
  const cache = queryClient.getQueryCache();
  const toRead = new Set<Query>();
  for (const query of cache.findAll({ predicate: isAiRequest })) {
    if (query.getObserversCount() === 0) {
      cache.remove(query);
      continue;
    }
    if (mustWait(query)) {
      // Without its data, and with the error that tells the next catch-up to wait as well.
      if (!isUnderWay(query)) query.setState({ data: undefined, status: 'error' });
      continue;
    }
    toRead.add(query);
    if (!isUnderWay(query)) query.reset();
  }
  // In the same tick, and it replaces a read under way.
  return queryClient.refetchQueries({ type: 'active', predicate: (query) => toRead.has(query) });
}

/**
 * The api has not said for too long that the answer may still be shown: it goes, until a read
 * succeeds. The error stays, with the wait of a `429`. A read under way goes too: cancelled later,
 * it would put the answer back.
 */
export function dropUnconfirmedAnswer(queryClient: QueryClient, requestId: string): void {
  const query = queryClient
    .getQueryCache()
    .find<AiRequest>({ queryKey: getAiRequestGetQueryKey(requestId) });
  if (!query?.state.error || !query.state.data?.result) return;
  void query.cancel({ silent: true });
  query.setState({ data: undefined, status: 'error', fetchStatus: 'idle' });
}
