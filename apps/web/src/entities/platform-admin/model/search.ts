import { ADMIN_USERS_QUERY_MAX_LENGTH, ADMIN_USERS_QUERY_MIN_LENGTH } from '@app/contracts';

/**
 * What a text in a search field asks for: everything (`{ q: undefined }`), that text, or nothing
 * yet (`null`: too short for the api).
 */
export function searchOf(text: string): { q: string | undefined } | null {
  const q = text.replaceAll('\u0000', '').trim().slice(0, ADMIN_USERS_QUERY_MAX_LENGTH);
  if (q === '') return { q: undefined };
  return q.length < ADMIN_USERS_QUERY_MIN_LENGTH ? null : { q };
}
