import { PASSWORD_RESET_TOKEN_PATTERN } from '@app/contracts';

/**
 * The token from the fragment of the emailed link (`/reset-password#<token>`). The fragment
 * never reaches a server, so the token is in no access log; the page then drops it from the
 * address bar and the history, so it does not linger after use. `undefined` when it is missing
 * or not a token.
 */
export function takeResetToken(
  location: Pick<Location, 'hash' | 'pathname' | 'search'>,
  history?: Pick<History, 'replaceState'>,
): string | undefined {
  const token = location.hash.replace(/^#/, '');
  if (location.hash) history?.replaceState(null, '', `${location.pathname}${location.search}`);
  return PASSWORD_RESET_TOKEN_PATTERN.test(token) ? token : undefined;
}
