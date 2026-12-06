import {
  GITHUB_OAUTH_TICKET_PATTERN,
  GithubOAuthErrorCodeSchema,
  type GithubOAuthErrorCode,
} from '@app/contracts';

export type GithubLandingFragment =
  | { kind: 'ticket'; ticket: string }
  | { kind: 'error'; code: GithubOAuthErrorCode }
  | { kind: 'missing' };

/**
 * What the api's redirect left in the fragment of `/login/github`: the one-time sign-in ticket
 * or the error code of a failed flow. The fragment never reaches a server, so neither appears in
 * an access log; the page then drops it from the address bar and the history, so it does not
 * linger after use.
 */
export function takeLandingFragment(
  location: Pick<Location, 'hash' | 'pathname' | 'search'>,
  history?: Pick<History, 'replaceState'>,
): GithubLandingFragment {
  const fragment = location.hash.replace(/^#/, '');
  if (location.hash) history?.replaceState(null, '', `${location.pathname}${location.search}`);
  const [name, ...rest] = fragment.split('=');
  const value = rest.join('=');
  if (name === 'ticket' && GITHUB_OAUTH_TICKET_PATTERN.test(value)) {
    return { kind: 'ticket', ticket: value };
  }
  if (name === 'error') {
    const code = GithubOAuthErrorCodeSchema.safeParse(value);
    if (code.success) return { kind: 'error', code: code.data };
  }
  return { kind: 'missing' };
}
