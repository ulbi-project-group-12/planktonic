import { getApiErrorCode, hasApiStatus, isApiError, SessionRefreshError } from '@/shared/api';

/**
 * The answers the api gives after it has looked for a copy stored under the key: no copy came of
 * this key. Any other refusal says nothing about an earlier try.
 */
const NO_COPY_CODES: ReadonlySet<string> = new Set([
  'message.not_found',
  'message.send_forbidden',
  'message.forward_forbidden',
  'message.client_msg_id_reused',
]);

/**
 * What a failed try tells about its copy: `lost`, it may have been stored; `noCopy`, there is
 * none under its key; `refused`, this try stored nothing and earlier ones are as unknown as before.
 */
export type ForwardOutcome = 'lost' | 'noCopy' | 'refused';

export function outcomeOf(failure: unknown): ForwardOutcome {
  // The api did nothing with the request.
  if (failure instanceof SessionRefreshError) return 'refused';
  // No answer at all (network, time limit) or one that cannot be read.
  if (!isApiError(failure)) return 'lost';
  const code = getApiErrorCode(failure)?.code;
  if (code !== undefined && NO_COPY_CODES.has(code)) return 'noCopy';
  return hasApiStatus(failure, 408) || failure.status >= 500 ? 'lost' : 'refused';
}

/**
 * Target and note as the server sees them: it compares ids without case and stores the note as
 * zod's `trim()` leaves it. The web does not normalize Unicode: a note in another normal form is
 * another pair, at worst one more copy.
 */
export function pairOf(targetId: string, note: string): string {
  return `${targetId.toLowerCase()}\n${note.trim()}`;
}

/** The pairs without a clear answer after one more try of `pair`. */
export function doubtAfter(
  doubtful: ReadonlySet<string>,
  pair: string,
  outcome: ForwardOutcome,
): ReadonlySet<string> {
  const next = new Set(doubtful);
  if (outcome === 'lost') next.add(pair);
  if (outcome === 'noCopy') next.delete(pair);
  return next;
}
